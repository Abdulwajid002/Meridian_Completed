-- 008_emails.sql
-- SRS 6.1: Emails table, backing the AI Communication Hub.
-- SRS 4.10: incoming messages are classified as Interview, Offer,
-- Rejection or General.
-- NFR-P5: at most 15 emails per sync, 3000 characters of each body.

CREATE TABLE IF NOT EXISTS emails (
    email_id         SERIAL PRIMARY KEY,
    user_id          INTEGER      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    gmail_message_id VARCHAR(120) NOT NULL,
    direction        VARCHAR(10)  NOT NULL,
    sender           VARCHAR(320),
    recipient        VARCHAR(320),
    subject          TEXT,
    body             TEXT,
    snippet          TEXT,
    category         VARCHAR(30),
    company_name     VARCHAR(200),
    summary          TEXT,
    message_date     TIMESTAMPTZ,
    synced_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    offenders TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_emails_direction') THEN
        RETURN;
    END IF;

    SELECT string_agg(DISTINCT direction, ', ')
      INTO offenders
      FROM emails
     WHERE direction NOT IN ('inbound', 'outbound');

    IF offenders IS NULL THEN
        ALTER TABLE emails
            ADD CONSTRAINT chk_emails_direction
            CHECK (direction IN ('inbound', 'outbound'));
    ELSE
        RAISE NOTICE 'Skipped chk_emails_direction: existing rows use direction value(s): %. Fix those rows, then re-run this migration.', offenders;
    END IF;
END $$;

DO $$
DECLARE
    offenders TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_emails_category') THEN
        RETURN;
    END IF;

    SELECT string_agg(DISTINCT category, ', ')
      INTO offenders
      FROM emails
     WHERE category IS NOT NULL AND category NOT IN ('interview', 'offer', 'rejection', 'general');

    IF offenders IS NULL THEN
        ALTER TABLE emails
            ADD CONSTRAINT chk_emails_category
            CHECK (category IS NULL OR category IN ('interview', 'offer', 'rejection', 'general'));
    ELSE
        RAISE NOTICE 'Skipped chk_emails_category: existing rows use category value(s): %. Fix those rows, then re-run this migration.', offenders;
    END IF;
END $$;

-- A Gmail message id is unique per user, so a repeated sync updates rather
-- than duplicating.
CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_user_message
    ON emails (user_id, gmail_message_id);

CREATE INDEX IF NOT EXISTS idx_emails_user_date
    ON emails (user_id, message_date DESC);
