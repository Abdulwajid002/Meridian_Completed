-- 001_users.sql
-- SRS 6.1: Users table. BR-5: an email address can be used for only one account.

CREATE TABLE IF NOT EXISTS users (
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

-- BR-5 enforced in the database, case-insensitively, because every
-- repository query looks users up with LOWER(email).
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
    ON users (LOWER(email));

-- Columns added after the first release: safe to re-run.
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone         VARCHAR(40);
ALTER TABLE users ADD COLUMN IF NOT EXISTS linkedin_url  TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS github_url    TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS portfolio_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS location      VARCHAR(150);
