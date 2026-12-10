-- 012_gmail_tokens_separate_iv.sql
--
-- Gives the refresh token its own IV and authentication tag.
--
-- WHY THIS MIGRATION EXISTS — A CRYPTOGRAPHIC FLAW IN THE SRS SCHEMA
--
-- SRS 6.1 defines GmailTokens with ONE token_iv and ONE token_auth_tag, but
-- TWO values to encrypt: the access token and the refresh token. Implemented
-- literally, that means encrypting two different plaintexts with the same key
-- and the same IV.
--
-- With AES-256-GCM that is not a minor shortcut, it is a break:
--
--   1. GCM is counter mode underneath. The keystream is a function of
--      (key, IV) alone, so two messages encrypted under the same pair are
--      masked with the IDENTICAL keystream. XOR the two ciphertexts and the
--      keystream cancels out, leaving the XOR of the access and refresh
--      tokens — recoverable without the key.
--
--   2. Worse, IV reuse in GCM leaks the authentication subkey H. With H an
--      attacker can forge a valid authentication tag for a message of their
--      choosing, so the "authenticated" half of authenticated encryption
--      stops holding. This is the well-known "forbidden attack" on GCM.
--
-- Point 2 matters most here. A forged tag means an attacker who can write to
-- the database could substitute a token of their own and have the application
-- accept it as authentic.
--
-- So each ciphertext gets its own random 96-bit IV. The nullable columns below
-- are additive; existing rows (there are none in practice, since Module 7 is
-- the first code to write this table) keep working, and tokenCrypto.js
-- generates a fresh IV per encryption.
--
-- Recorded as a deviation from SRS 6.1 in CHANGELOG_FIXES.md. The requirement
-- it implements — REQ-10.3, "store access and refresh tokens encrypted with
-- AES-256-GCM" — is satisfied more strictly than the table definition allowed.

ALTER TABLE gmail_tokens ADD COLUMN IF NOT EXISTS refresh_token_iv       TEXT;
ALTER TABLE gmail_tokens ADD COLUMN IF NOT EXISTS refresh_token_auth_tag TEXT;

COMMENT ON COLUMN gmail_tokens.token_iv IS
    'Random 96-bit IV for access_token_enc. Never reused.';
COMMENT ON COLUMN gmail_tokens.refresh_token_iv IS
    'Separate random 96-bit IV for refresh_token_enc. Sharing one IV between the two '
    'ciphertexts would leak the GCM authentication subkey — see migration 012.';
