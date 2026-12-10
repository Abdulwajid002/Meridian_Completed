-- ════════════════════════════════════════════════════════════════════════
--  Meridian — full schema rebuild
--  Target database: meridian_db  (PostgreSQL 13 or newer)
-- ════════════════════════════════════════════════════════════════════════
--
--  ⚠  THIS SCRIPT DELETES ALL DATA IN THESE TABLES.
--     Every user, resume, job and match is destroyed and recreated empty.
--     Uploaded resume FILES on disk are not touched, but the rows pointing
--     at them are, so clear Backend/uploads/ afterwards to avoid orphans.
--
--     Back up first if there is anything you want to keep:
--         pg_dump -U postgres -d meridian_db > meridian_backup.sql
--
--  ── WHY THIS FILE IS NOT IN migrations/ ────────────────────────────────
--  scripts/migrate.js runs every .sql file in Backend/migrations/ in order.
--  A DROP script in that folder would wipe the database on every migrate
--  run. It lives in Backend/sql/ so that can never happen.
--
--  ── HOW TO RUN ─────────────────────────────────────────────────────────
--  psql:    psql -U postgres -d meridian_db -f Backend/sql/rebuild_schema.sql
--  pgAdmin: open meridian_db -> Query Tool -> paste this whole file -> Execute
--
--  Afterwards, from the Backend folder, run:
--      npm run migrate     (records these in schema_migrations; safe, every
--                           statement in migrations/ is IF NOT EXISTS)
--      npm run doctor      (confirms every table, column and index)
--
--  ── WHAT CHANGED FROM THE SCHEMA YOU SENT ME ───────────────────────────
--  1. email_otps          ADDED — it was missing entirely. This is the table
--                         behind the OTP signup and password-reset flows, and
--                         the reason for the "column attempts ... does not
--                         exist" error.
--  2. resumes             + extracted_skills, manual_skills
--  3. jobs                + is_remote, posted_at
--  4. job_matches         + skill_overlap, tfidf_score  (so a score can be
--                         explained, per SRS 5.4 Explainability)
--  5. gmail_tokens        token columns renamed to *_enc, + token_iv and
--                         token_auth_tag. SRS 5.3 and the proposal both
--                         require AES-256-GCM encryption at rest, so the
--                         column names make a plaintext write obviously
--                         wrong in review.
--  6. emails              gmail_message_id made unique PER USER rather than
--                         globally. Two users can legitimately receive the
--                         same message id; a global UNIQUE would make the
--                         second user's sync fail.
--  7. users.email         case-insensitive unique index, because every
--                         repository query looks users up with LOWER(email).
--                         A plain UNIQUE would let alice@x.com and
--                         Alice@x.com both register, then make login
--                         ambiguous.
--  8. TIMESTAMP           → TIMESTAMPTZ everywhere. TIMESTAMP without a zone
--                         silently shifts if the server timezone changes,
--                         which breaks OTP expiry comparisons.
--  9. whatsapp_jobs       kept your richer columns AND added message_hash for
--                         de-duplication. Group job posts get forwarded
--                         constantly, so the same lead arrives many times.
-- 10. CHECK constraints   added on status, direction, category, score ranges
--                         to match REQ-4.2, BR-4 and SRS 4.10.
-- ════════════════════════════════════════════════════════════════════════

BEGIN;

-- ── Drop everything, children first ────────────────────────────────────
-- CASCADE also removes the dependent indexes and constraints.
DROP TABLE IF EXISTS notifications   CASCADE;
DROP TABLE IF EXISTS whatsapp_jobs   CASCADE;
DROP TABLE IF EXISTS emails          CASCADE;
DROP TABLE IF EXISTS gmail_tokens    CASCADE;
DROP TABLE IF EXISTS proposals       CASCADE;
DROP TABLE IF EXISTS job_matches     CASCADE;
DROP TABLE IF EXISTS jobs            CASCADE;
DROP TABLE IF EXISTS email_otps      CASCADE;
DROP TABLE IF EXISTS resumes         CASCADE;
DROP TABLE IF EXISTS users           CASCADE;

-- The migration ledger is dropped too, so `npm run migrate` re-records
-- everything cleanly instead of believing migrations it never applied here.
DROP TABLE IF EXISTS schema_migrations CASCADE;


-- ════════════════════════════════════════════════════════════════════════
--  1. users                                                    (SRS 6.1)
-- ════════════════════════════════════════════════════════════════════════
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

-- BR-5: one account per email address, enforced case-insensitively because
-- userRepository looks users up with LOWER(email).
CREATE UNIQUE INDEX idx_users_email_lower ON users (LOWER(email));


-- ════════════════════════════════════════════════════════════════════════
--  2. resumes                                        (SRS 6.1, REQ-4.x)
-- ════════════════════════════════════════════════════════════════════════
-- extracted_skills and manual_skills hold JSON arrays as TEXT, per SRS 6.1
-- ("saved as JSON text"). They are kept apart so re-parsing a resume never
-- wipes a skill the user typed in by hand (REQ-4.7).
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

    CONSTRAINT chk_resumes_status
        CHECK (status IN ('pending', 'processed', 'failed'))
);

CREATE INDEX idx_resumes_user ON resumes (user_id, uploaded_at DESC);

-- REQ-4.8 / SRS 6.1: only one active resume per user. A partial unique index
-- makes the database the arbiter — application code alone cannot guarantee
-- it, because "deactivate all, then insert" is two statements and two
-- concurrent uploads could both end up active.
CREATE UNIQUE INDEX idx_resumes_one_active
    ON resumes (user_id)
    WHERE is_active = TRUE;


-- ════════════════════════════════════════════════════════════════════════
--  3. email_otps                              ← THIS IS THE MISSING TABLE
-- ════════════════════════════════════════════════════════════════════════
-- Backs the 6-digit OTP for signup and password reset.
--
-- `attempts` is the column your server was failing on. It counts failed
-- verifications so a 6-digit code cannot be brute-forced inside its
-- 10-minute window — 900,000 guesses is minutes of scripting without it.
--
-- NOTE FOR YOUR SRS: this table is not in SRS section 6.1, which lists only
-- nine tables, and the SRS has no OTP requirement at all. Add a feature
-- section for Email Verification and Password Reset, and add Email_OTPs to
-- 6.1's table list.
CREATE TABLE email_otps (
    otp_id       SERIAL PRIMARY KEY,
    email        VARCHAR(255) NOT NULL,
    otp_code     VARCHAR(6)   NOT NULL,
    purpose      VARCHAR(50)  NOT NULL,
    temp_payload TEXT,
    attempts     INTEGER      NOT NULL DEFAULT 0,
    expires_at   TIMESTAMPTZ  NOT NULL,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_email_otps_purpose
        CHECK (purpose IN ('SIGNUP', 'FORGOT_PASSWORD'))
);

CREATE INDEX idx_email_otps_lookup ON email_otps (email, purpose, expires_at);


-- ════════════════════════════════════════════════════════════════════════
--  4. jobs                                            (SRS 6.1, REQ-5.x)
-- ════════════════════════════════════════════════════════════════════════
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

-- REQ-5.2: de-duplicate by URL. With this index the repository can use
-- INSERT ... ON CONFLICT (job_url) DO NOTHING, which is race-free. An
-- application-level "SELECT then INSERT" is not: two concurrent syncs can
-- both find the URL absent and both insert it.
CREATE UNIQUE INDEX idx_jobs_url ON jobs (job_url);

-- REQ-5.3 / REQ-5.4: paginated browsing, newest first, with a location filter.
CREATE INDEX idx_jobs_fetched  ON jobs (fetched_at DESC);
CREATE INDEX idx_jobs_location ON jobs (LOWER(location));


-- ════════════════════════════════════════════════════════════════════════
--  5. job_matches                                     (SRS 6.1, REQ-6.x)
-- ════════════════════════════════════════════════════════════════════════
-- skill_overlap and tfidf_score store the two halves of the 70/30 score
-- separately, so the UI can explain WHY a job scored what it did rather than
-- only showing the total (SRS 5.4, Explainability).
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

    -- REQ-6.1: score is 0-100.
    CONSTRAINT chk_job_matches_score
        CHECK (match_score >= 0 AND match_score <= 100),

    -- REQ-6.6: unique per user, resume AND job — three columns, not two.
    -- With only (user_id, job_id), switching your active resume would
    -- overwrite the previous resume's scores. The Nexus report documents
    -- hitting exactly that bug and having to migrate the constraint.
    CONSTRAINT uq_user_resume_job UNIQUE (user_id, resume_id, job_id)
);

-- REQ-6.7: list the active resume's matches in descending score order.
CREATE INDEX idx_job_matches_rank
    ON job_matches (user_id, resume_id, match_score DESC);

-- Named to match what the code and doctor.js look for.
CREATE UNIQUE INDEX idx_job_matches_unique
    ON job_matches (user_id, resume_id, job_id);


-- ════════════════════════════════════════════════════════════════════════
--  6. proposals                                        (SRS 6.1, SRS 4.7)
-- ════════════════════════════════════════════════════════════════════════
CREATE TABLE proposals (
    proposal_id   SERIAL PRIMARY KEY,
    user_id       INTEGER     NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    job_id        INTEGER     REFERENCES jobs(job_id) ON DELETE SET NULL,
    proposal_type VARCHAR(40) NOT NULL,
    proposal_text TEXT        NOT NULL,
    status        VARCHAR(20) NOT NULL DEFAULT 'draft',

    -- Module 6 (migration 011), additive to the SRS 6.1 definition.
    -- model_used: which OpenRouter model actually answered, so REQ-7.3's
    -- fallback is evidenced in the data and not only claimed in the report.
    -- is_mock: marks placeholder text produced with LLM_MODE=mock, so a draft
    -- generated without an API key can never be mistaken for real output.
    model_used    VARCHAR(120),
    is_mock       BOOLEAN     NOT NULL DEFAULT FALSE,

    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- BR-4: exactly four statuses.
    CONSTRAINT chk_proposals_status
        CHECK (status IN ('draft', 'sent', 'interviewing', 'archived')),

    CONSTRAINT chk_proposals_type
        CHECK (proposal_type IN ('cover_letter', 'proposal', 'tailored_resume', 'application_kit'))
);

-- job_id is ON DELETE SET NULL, not CASCADE: if a job listing is removed by
-- the REQ-5.6 cleanup, the cover letter the user wrote should survive.
CREATE INDEX idx_proposals_user ON proposals (user_id, created_at DESC);

-- Covers the REQ-9.4 list query: filter by type and status, newest first.
CREATE INDEX idx_proposals_user_type_status
    ON proposals (user_id, proposal_type, status, created_at DESC);


-- ════════════════════════════════════════════════════════════════════════
--  7. gmail_tokens                                   (SRS 6.1, SRS 4.10)
-- ════════════════════════════════════════════════════════════════════════
-- SRS 5.3 and proposal section 9 both require AES-256-GCM encryption of
-- these tokens at rest. These columns hold CIPHERTEXT. The _enc suffix plus
-- the separate iv and auth_tag columns exist so that a plaintext write is
-- obviously wrong during code review — a column called access_token invites
-- one.
CREATE TABLE gmail_tokens (
    user_id            INTEGER     PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    access_token_enc   TEXT        NOT NULL,
    refresh_token_enc  TEXT,
    token_iv           TEXT        NOT NULL,
    token_auth_tag     TEXT        NOT NULL,
    scope              TEXT,
    token_expiry       TIMESTAMPTZ,
    connected_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- ════════════════════════════════════════════════════════════════════════
--  8. emails                                         (SRS 6.1, SRS 4.10)
-- ════════════════════════════════════════════════════════════════════════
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

    CONSTRAINT chk_emails_direction
        CHECK (direction IN ('inbound', 'outbound')),

    -- SRS 4.10: Interview, Offer, Rejection or General. NULL until classified.
    CONSTRAINT chk_emails_category
        CHECK (category IS NULL OR category IN ('interview', 'offer', 'rejection', 'general'))
);

-- Unique PER USER, not globally. Your version had
--   gmail_message_id VARCHAR(255) UNIQUE
-- which would make a second user's sync fail if two accounts ever saw the
-- same message id. Scoping it by user also lets a repeat sync update rather
-- than duplicate.
CREATE UNIQUE INDEX idx_emails_user_message ON emails (user_id, gmail_message_id);
CREATE INDEX idx_emails_user_date ON emails (user_id, message_date DESC);


-- ════════════════════════════════════════════════════════════════════════
--  9. whatsapp_jobs                                  (SRS 6.1, SRS 4.12)
-- ════════════════════════════════════════════════════════════════════════
-- Your richer column set is kept. Three columns are renamed to the names the
-- application code uses, with your originals noted:
--     company_name    -> company
--     recruiter_email -> contact_email
--     is_job          -> is_extracted
--
-- BR-7 / SRS 5.2: WhatsApp is READ-ONLY. There is deliberately no column for
-- outbound messages, because no code path may send one.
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

    CONSTRAINT chk_whatsapp_score
        CHECK (match_score IS NULL OR (match_score >= 0 AND match_score <= 100))
);

-- Group job posts get forwarded and reposted constantly. Hashing the raw text
-- de-duplicates the same lead arriving twice, the way job_url does for jobs.
CREATE UNIQUE INDEX idx_whatsapp_jobs_hash ON whatsapp_jobs (message_hash);
CREATE INDEX idx_whatsapp_jobs_pending ON whatsapp_jobs (is_extracted, created_at DESC);


-- ════════════════════════════════════════════════════════════════════════
-- 10. notifications                          (SRS 6.1, REQ-6.8, SRS 4.15)
-- ════════════════════════════════════════════════════════════════════════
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

-- Drives the unread badge without a full table scan.
CREATE INDEX idx_notifications_unread
    ON notifications (user_id, is_read, created_at DESC);


COMMIT;


-- ════════════════════════════════════════════════════════════════════════
--  VERIFICATION — these should all come back clean
-- ════════════════════════════════════════════════════════════════════════

-- Expect 10.
SELECT COUNT(*) AS tables_created
  FROM information_schema.tables
 WHERE table_schema = 'public'
   AND table_name IN ('users','resumes','email_otps','jobs','job_matches',
                      'proposals','gmail_tokens','emails','whatsapp_jobs',
                      'notifications');

-- Expect one row: attempts | integer | 0
SELECT column_name, data_type, column_default
  FROM information_schema.columns
 WHERE table_name = 'email_otps' AND column_name = 'attempts';

-- Every table with its column count.
SELECT table_name, COUNT(*) AS columns
  FROM information_schema.columns
 WHERE table_schema = 'public'
 GROUP BY table_name
 ORDER BY table_name;

-- The four indexes that enforce the SRS rules. Expect 4 rows.
SELECT indexname
  FROM pg_indexes
 WHERE schemaname = 'public'
   AND indexname IN ('idx_resumes_one_active', 'idx_jobs_url',
                     'idx_job_matches_unique', 'idx_email_otps_lookup')
 ORDER BY indexname;
