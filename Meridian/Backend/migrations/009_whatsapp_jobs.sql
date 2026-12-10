-- 009_whatsapp_jobs.sql
-- SRS 6.1: WhatsApp_Jobs table.
-- SRS 4.12: unstructured group messages parsed into structured job leads.
-- BR-7 / SRS 5.2: WhatsApp is READ-ONLY. There is deliberately no column
-- here for outbound messages, because no code path may send one.

CREATE TABLE IF NOT EXISTS whatsapp_jobs (
    id                  SERIAL PRIMARY KEY,
    source_channel      VARCHAR(120) NOT NULL,
    source_channel_name VARCHAR(200),
    message_hash        VARCHAR(64)  NOT NULL,
    raw_text            TEXT         NOT NULL,
    title               VARCHAR(300),
    company             VARCHAR(200),
    contact_email       VARCHAR(320),
    budget              VARCHAR(120),
    is_extracted        BOOLEAN      NOT NULL DEFAULT FALSE,
    received_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Group messages get forwarded and reposted constantly. Hashing the raw text
-- de-duplicates the same lead arriving twice, the same way job_url does for
-- the jobs table.
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_jobs_hash
    ON whatsapp_jobs (message_hash);

CREATE INDEX IF NOT EXISTS idx_whatsapp_jobs_pending
    ON whatsapp_jobs (is_extracted, created_at DESC);
