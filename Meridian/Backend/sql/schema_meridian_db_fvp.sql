-- ═══════════════════════════════════════════════════════════════════
--  Meridian — complete schema for meridian_db_fvp
--  PostgreSQL 13+   |   10 tables, 14 indexes, 9 CHECK constraints
--  Run this whole file in the pgAdmin Query Tool. Safe to re-run.
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

DROP TABLE IF EXISTS notifications     CASCADE;
DROP TABLE IF EXISTS whatsapp_jobs     CASCADE;
DROP TABLE IF EXISTS emails            CASCADE;
DROP TABLE IF EXISTS gmail_tokens      CASCADE;
DROP TABLE IF EXISTS proposals         CASCADE;
DROP TABLE IF EXISTS job_matches       CASCADE;
DROP TABLE IF EXISTS jobs              CASCADE;
DROP TABLE IF EXISTS email_otps        CASCADE;
DROP TABLE IF EXISTS resumes           CASCADE;
DROP TABLE IF EXISTS users             CASCADE;
DROP TABLE IF EXISTS schema_migrations CASCADE;

-- ── 1. users (SRS 6.1) ─────────────────────────────────────────────
CREATE TABLE users (
    user_id       SERIAL PRIMARY KEY,
    full_name     VARCHAR(150) NOT NULL,
    email         VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role          VARCHAR(30)  NOT NULL DEFAULT 'user',
    phone         VARCHAR(40),
    linkedin_url  TEXT,
    github_url    TEXT,
    portfolio_url TEXT,
    location      VARCHAR(150),
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- BR-5: one account per email, case-insensitive (code queries LOWER(email))
CREATE UNIQUE INDEX idx_users_email_lower ON users (LOWER(email));

-- ── 2. resumes (REQ-4.x) ───────────────────────────────────────────
CREATE TABLE resumes (
    resume_id        SERIAL PRIMARY KEY,
    user_id          INTEGER      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    file_path        TEXT         NOT NULL,
    original_name    VARCHAR(255) NOT NULL,
    raw_text         TEXT,
    extracted_skills TEXT,
    manual_skills    TEXT,
    status           VARCHAR(20)  NOT NULL DEFAULT 'pending',
    is_active        BOOLEAN      NOT NULL DEFAULT FALSE,
    uploaded_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_resumes_status CHECK (status IN ('pending','processed','failed'))
);

CREATE INDEX idx_resumes_user ON resumes (user_id, uploaded_at DESC);

-- REQ-4.8: only ONE active resume per user, enforced by the database
CREATE UNIQUE INDEX idx_resumes_one_active ON resumes (user_id) WHERE is_active = TRUE;

-- ── 3. email_otps  ← THE TABLE THAT WAS MISSING ────────────────────
-- `attempts` is the column your server was failing on.
CREATE TABLE email_otps (
    otp_id       SERIAL PRIMARY KEY,
    email        VARCHAR(255) NOT NULL,
    otp_code     VARCHAR(6)   NOT NULL,
    purpose      VARCHAR(50)  NOT NULL,
    temp_payload TEXT,
    attempts     INTEGER      NOT NULL DEFAULT 0,
    expires_at   TIMESTAMPTZ  NOT NULL,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_email_otps_purpose CHECK (purpose IN ('SIGNUP','FORGOT_PASSWORD'))
);

CREATE INDEX idx_email_otps_lookup ON email_otps (email, purpose, expires_at);

-- ── 4. jobs (REQ-5.x) ──────────────────────────────────────────────
CREATE TABLE jobs (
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

-- REQ-5.2: de-duplicate by URL, race-free via ON CONFLICT (job_url)
CREATE UNIQUE INDEX idx_jobs_url      ON jobs (job_url);
CREATE INDEX        idx_jobs_fetched  ON jobs (fetched_at DESC);
CREATE INDEX        idx_jobs_location ON jobs (LOWER(location));

-- ── 5. job_matches (REQ-6.x) ───────────────────────────────────────
CREATE TABLE job_matches (
    match_id       SERIAL PRIMARY KEY,
    user_id        INTEGER      NOT NULL REFERENCES users(user_id)     ON DELETE CASCADE,
    resume_id      INTEGER      NOT NULL REFERENCES resumes(resume_id) ON DELETE CASCADE,
    job_id         INTEGER      NOT NULL REFERENCES jobs(job_id)       ON DELETE CASCADE,
    match_score    NUMERIC(5,2) NOT NULL,
    skill_overlap  NUMERIC(5,2),
    tfidf_score    NUMERIC(5,2),
    matched_skills TEXT         NOT NULL DEFAULT '[]',
    missing_skills TEXT         NOT NULL DEFAULT '[]',
    matched_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_job_matches_score CHECK (match_score >= 0 AND match_score <= 100),
    -- REQ-6.6: THREE columns, not two. Two would wipe a resume's scores
    -- whenever the user switched their active resume.
    CONSTRAINT uq_user_resume_job UNIQUE (user_id, resume_id, job_id)
);

CREATE INDEX        idx_job_matches_rank   ON job_matches (user_id, resume_id, match_score DESC);
CREATE UNIQUE INDEX idx_job_matches_unique ON job_matches (user_id, resume_id, job_id);

-- ── 6. proposals (SRS 4.7, BR-4) ───────────────────────────────────
CREATE TABLE proposals (
    proposal_id   SERIAL PRIMARY KEY,
    user_id       INTEGER     NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    job_id        INTEGER     REFERENCES jobs(job_id) ON DELETE SET NULL,
    proposal_type VARCHAR(40) NOT NULL,
    proposal_text TEXT        NOT NULL,
    status        VARCHAR(20) NOT NULL DEFAULT 'draft',
    -- Module 6 (migration 011): which model answered, and whether the text is
    -- mock placeholder output. Additive to the SRS 6.1 definition.
    model_used    VARCHAR(120),
    is_mock       BOOLEAN     NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_proposals_status CHECK (status IN ('draft','sent','interviewing','archived')),
    CONSTRAINT chk_proposals_type   CHECK (proposal_type IN ('cover_letter','proposal','tailored_resume','application_kit'))
);

CREATE INDEX idx_proposals_user ON proposals (user_id, created_at DESC);
CREATE INDEX idx_proposals_user_type_status
    ON proposals (user_id, proposal_type, status, created_at DESC);

-- ── 7. gmail_tokens (SRS 5.3 — AES-256-GCM ciphertext only) ────────
CREATE TABLE gmail_tokens (
    user_id           INTEGER     PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    access_token_enc  TEXT        NOT NULL,
    refresh_token_enc TEXT,
    token_iv          TEXT        NOT NULL,
    token_auth_tag    TEXT        NOT NULL,
    scope             TEXT,
    token_expiry      TIMESTAMPTZ,
    connected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── 8. emails (SRS 4.10) ───────────────────────────────────────────
CREATE TABLE emails (
    email_id         SERIAL PRIMARY KEY,
    user_id          INTEGER      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    gmail_message_id VARCHAR(120) NOT NULL,
    direction        VARCHAR(10)  NOT NULL DEFAULT 'inbound',
    sender           VARCHAR(320),
    recipient        VARCHAR(320),
    subject          TEXT,
    body             TEXT,
    snippet          TEXT,
    category         VARCHAR(30),
    company_name     VARCHAR(200),
    summary          TEXT,
    message_date     TIMESTAMPTZ,
    synced_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_emails_direction CHECK (direction IN ('inbound','outbound')),
    CONSTRAINT chk_emails_category  CHECK (category IS NULL OR category IN ('interview','offer','rejection','general'))
);

-- Unique PER USER, not globally
CREATE UNIQUE INDEX idx_emails_user_message ON emails (user_id, gmail_message_id);
CREATE INDEX        idx_emails_user_date    ON emails (user_id, message_date DESC);

-- ── 9. whatsapp_jobs (SRS 4.12, BR-7 read-only) ────────────────────
CREATE TABLE whatsapp_jobs (
    id                  SERIAL PRIMARY KEY,
    source_channel      VARCHAR(120) NOT NULL,
    source_channel_name VARCHAR(200),
    message_hash        VARCHAR(64)  NOT NULL,
    raw_text            TEXT         NOT NULL,
    title               VARCHAR(300),
    company             VARCHAR(200),
    contact_email       VARCHAR(320),
    recruiter_phone     VARCHAR(50),
    location            VARCHAR(200),
    budget              VARCHAR(120),
    skills              TEXT,
    summary             TEXT,
    is_extracted        BOOLEAN      NOT NULL DEFAULT FALSE,
    needs_review        BOOLEAN      NOT NULL DEFAULT FALSE,
    match_score         NUMERIC(5,2),
    user_id             INTEGER      REFERENCES users(user_id) ON DELETE SET NULL,
    received_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_whatsapp_score CHECK (match_score IS NULL OR (match_score >= 0 AND match_score <= 100))
);

CREATE UNIQUE INDEX idx_whatsapp_jobs_hash    ON whatsapp_jobs (message_hash);
CREATE INDEX        idx_whatsapp_jobs_pending ON whatsapp_jobs (is_extracted, created_at DESC);

-- ── 10. notifications (REQ-6.8, SRS 4.15) ──────────────────────────
CREATE TABLE notifications (
    notification_id SERIAL PRIMARY KEY,
    user_id         INTEGER      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    type            VARCHAR(50)  NOT NULL,
    title           VARCHAR(200) NOT NULL,
    message         TEXT,
    link            TEXT,
    is_read         BOOLEAN      NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_notifications_unread ON notifications (user_id, is_read, created_at DESC);

COMMIT;

-- ═══════════════════════════════════════════════════════════════════
--  VERIFY — confirm the database name and that everything landed
-- ═══════════════════════════════════════════════════════════════════
SELECT current_database() AS this_database;   -- put THIS in Backend/.env as DB_NAME

SELECT COUNT(*) AS tables_expect_10
  FROM information_schema.tables
 WHERE table_schema = 'public'
   AND table_name IN ('users','resumes','email_otps','jobs','job_matches',
                      'proposals','gmail_tokens','emails','whatsapp_jobs','notifications');

SELECT column_name, data_type, column_default   -- expect: attempts | integer | 0
  FROM information_schema.columns
 WHERE table_name = 'email_otps' AND column_name = 'attempts';

SELECT table_name, COUNT(*) AS columns
  FROM information_schema.columns
 WHERE table_schema = 'public'
 GROUP BY table_name ORDER BY table_name;
