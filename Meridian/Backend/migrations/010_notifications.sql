-- 010_notifications.sql
-- SRS 6.1: Notifications table.
-- REQ-6.8: an in-app notification when bulk matching completes.
-- SRS 4.15: alert on new high-scoring matches (score > 80).

CREATE TABLE IF NOT EXISTS notifications (
    notification_id SERIAL PRIMARY KEY,
    user_id         INTEGER      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    type            VARCHAR(50)  NOT NULL,
    title           VARCHAR(200) NOT NULL,
    message         TEXT,
    link            TEXT,
    is_read         BOOLEAN      NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Drives the unread badge in the sidebar without a full table scan.
CREATE INDEX IF NOT EXISTS idx_notifications_unread
    ON notifications (user_id, is_read, created_at DESC);
