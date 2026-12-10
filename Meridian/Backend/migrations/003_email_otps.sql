-- 003_email_otps.sql
-- Backs the 6-digit email OTP flow for signup and password reset.
--
-- NOTE: this table is NOT in SRS 6.1, which lists only nine tables.
-- Add it there, along with a feature section for Email Verification and
-- Password Reset — the SRS currently has no OTP requirement at all.
--
-- IMPORTANT: this migration must survive running against a database where
-- email_otps ALREADY EXISTS, created by the original scripts/migrate_otps.js.
-- The first version of this file added a CHECK constraint before dealing with
-- legacy rows, so one row with an unexpected `purpose` value aborted the whole
-- transaction — which rolled back the ADD COLUMN below it, leaving the server
-- reporting: column "attempts" of relation "email_otps" does not exist.

CREATE TABLE IF NOT EXISTS email_otps (
    otp_id       SERIAL PRIMARY KEY,
    email        VARCHAR(255) NOT NULL,
    otp_code     VARCHAR(6)   NOT NULL,
    purpose      VARCHAR(50)  NOT NULL,
    temp_payload TEXT,
    attempts     INTEGER      NOT NULL DEFAULT 0,
    expires_at   TIMESTAMPTZ  NOT NULL,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Added after the first release: counts failed verification attempts so a
-- 6-digit code cannot be brute-forced inside its 10-minute window.
ALTER TABLE email_otps ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

-- ─────────────────────────────────────────────────────────────────────
-- Clean legacy rows BEFORE constraining the column.
--
-- OTP rows are ephemeral by design: every one expires within
-- OTP_TTL_MINUTES (10 by default), so there is nothing of value to preserve
-- here. Anything already expired is deleted outright, and any surviving
-- row whose purpose does not match the two supported flows is deleted too.
-- The user simply requests a new code.
-- ─────────────────────────────────────────────────────────────────────
DELETE FROM email_otps WHERE expires_at < NOW();

-- Normalise case first, in case an earlier version wrote 'signup' lowercase.
UPDATE email_otps SET purpose = UPPER(purpose) WHERE purpose <> UPPER(purpose);

DELETE FROM email_otps WHERE purpose NOT IN ('SIGNUP', 'FORGOT_PASSWORD');

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_email_otps_purpose'
    ) THEN
        ALTER TABLE email_otps
            ADD CONSTRAINT chk_email_otps_purpose
            CHECK (purpose IN ('SIGNUP', 'FORGOT_PASSWORD'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_email_otps_lookup
    ON email_otps (email, purpose, expires_at);
