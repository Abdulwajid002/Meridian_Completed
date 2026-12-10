-- 007_gmail_tokens.sql
-- SRS 6.1: GmailTokens table.
-- SRS 5.3 + Proposal section 9: "Gmail access and refresh tokens shall be
-- encrypted with AES-256-GCM before they are saved." The columns below store
-- CIPHERTEXT, never plaintext tokens. Encryption happens in the application
-- layer (Module 7) — the column names say _enc to make a plaintext write
-- obviously wrong during code review.

CREATE TABLE IF NOT EXISTS gmail_tokens (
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
