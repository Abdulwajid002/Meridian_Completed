-- 013_emails_srs_categories.sql
--
-- Corrects the email category constraint to the five values REQ-10.7 actually
-- specifies, and adds the two threading columns replies need.
--
-- WHY: migration 008 constrained category to
--     ('interview', 'offer', 'rejection', 'general')
-- but REQ-10.7 reads:
--     "The system shall classify each email as Interview Invite, Rejection,
--      Offer, Action Required, or Other, with a company name and summary;
--      if one email fails, it shall be set to Other."
--
-- Two discrepancies, both mine, introduced when the table was written in
-- Module 0 before the classifier existed:
--
--   * 'action_required' was missing entirely. It is the category that carries
--     the most weight for a user — an email asking them to send a document or
--     book a slot is the one with a deadline attached — and without it those
--     emails would have been filed as 'general' and lost among the noise.
--   * 'general' is not an SRS value; the fallback category is 'other', and
--     REQ-10.7 names it explicitly as where a failed classification goes.
--
-- Written defensively, in the same style as 003 and 008: any existing row is
-- migrated to a valid value BEFORE the new constraint is applied, so this
-- cannot abort half way and leave later migrations unapplied — the failure
-- mode that cost a whole evening on the email_otps table.

-- 1. Move any legacy value onto the SRS vocabulary first.
UPDATE emails SET category = 'other'            WHERE category = 'general';
UPDATE emails SET category = 'interview_invite' WHERE category = 'interview';

-- Anything else unrecognised also becomes 'other', which is exactly what
-- REQ-10.7 prescribes for an email that could not be classified.
UPDATE emails
   SET category = 'other'
 WHERE category IS NOT NULL
   AND category NOT IN ('interview_invite', 'rejection', 'offer', 'action_required', 'other');

-- 2. Replace the constraint.
ALTER TABLE emails DROP CONSTRAINT IF EXISTS chk_emails_category;

DO $$
DECLARE
    offenders TEXT;
BEGIN
    SELECT string_agg(DISTINCT category, ', ')
      INTO offenders
      FROM emails
     WHERE category IS NOT NULL
       AND category NOT IN ('interview_invite', 'rejection', 'offer', 'action_required', 'other');

    IF offenders IS NULL THEN
        ALTER TABLE emails
            ADD CONSTRAINT chk_emails_category
            CHECK (category IS NULL OR category IN
                   ('interview_invite', 'rejection', 'offer', 'action_required', 'other'));
    ELSE
        RAISE NOTICE 'Skipped chk_emails_category: rows still hold category value(s): %. Fix those rows, then re-run.', offenders;
    END IF;
END $$;

-- 3. Threading columns.
--
-- thread_id lets the UI group a conversation and lets Send-as-reply attach to
-- the right thread without a second Gmail round trip. message_id_header is
-- the RFC 2822 Message-ID, which has to go into In-Reply-To and References
-- or the reply arrives as a new conversation rather than threaded under the
-- recruiter's email.
ALTER TABLE emails ADD COLUMN IF NOT EXISTS thread_id         VARCHAR(120);
ALTER TABLE emails ADD COLUMN IF NOT EXISTS message_id_header VARCHAR(400);

CREATE INDEX IF NOT EXISTS idx_emails_user_category
    ON emails (user_id, category, message_date DESC);

COMMENT ON COLUMN emails.category IS
    'REQ-10.7: interview_invite | rejection | offer | action_required | other. '
    'A failed classification is stored as other, never left NULL.';
