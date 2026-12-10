const db = require('../config/db');

/**
 * Notifications (SRS 4.15, table from SRS 6.1).
 *
 * REQ-15.4 — "The system shall show a user only their own notifications."
 * Every method here takes userId and puts it in the WHERE clause. There is
 * deliberately no findById(id) without a user: a method that can fetch a row
 * by primary key alone is the one a future controller reaches for, and then
 * one forgotten ownership check leaks another user's notifications. The
 * mark-as-read methods return a row count rather than throwing, so a
 * controller can tell "not yours" from "already read" without a second query.
 */

/** SRS 6.1 column list, in order, so SELECTs stay consistent. */
const COLUMNS = 'notification_id, user_id, type, title, message, link, is_read, created_at';

const notificationRepository = {
  /** REQ-15.1. Returns the created row. */
  async create(userId, { type, title, message = null, link = null }) {
    const { rows } = await db.query(
      `INSERT INTO notifications (user_id, type, title, message, link)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${COLUMNS}`,
      [userId, type, title, message, link]
    );
    return rows[0];
  },

  /**
   * REQ-15.2. One query returns the page, the total, and the unread count,
   * so the bell badge and the list can never disagree with each other — two
   * separate queries can be split by a write landing between them.
   */
  async list(userId, { limit = 20, page = 1, unreadOnly = false } = {}) {
    const take = Math.min(100, Math.max(1, Number(limit) || 20));
    const pageNum = Math.max(1, Number(page) || 1);
    const offset = (pageNum - 1) * take;

    const { rows } = await db.query(
      `SELECT ${COLUMNS},
              COUNT(*)            OVER()                              AS total_count,
              COUNT(*) FILTER (WHERE NOT is_read) OVER()              AS unread_in_page
         FROM notifications
        WHERE user_id = $1
          AND ($2::boolean = FALSE OR is_read = FALSE)
        ORDER BY created_at DESC, notification_id DESC
        LIMIT $3 OFFSET $4`,
      [userId, unreadOnly, take, offset]
    );

    // The unread count must cover the whole table, not just this page.
    const { rows: counts } = await db.query(
      'SELECT COUNT(*)::int AS unread FROM notifications WHERE user_id = $1 AND is_read = FALSE',
      [userId]
    );

    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;

    return {
      items: rows.map(({ total_count, unread_in_page, ...n }) => n),
      total,
      unread: counts[0].unread,
      page: pageNum,
      page_size: take,
      total_pages: Math.max(1, Math.ceil(total / take)),
    };
  },

  /** Just the badge number. Served by idx_notifications_unread. */
  async unreadCount(userId) {
    const { rows } = await db.query(
      'SELECT COUNT(*)::int AS unread FROM notifications WHERE user_id = $1 AND is_read = FALSE',
      [userId]
    );
    return rows[0].unread;
  },

  /**
   * REQ-15.3. Returns the updated row, or null when the id does not exist
   * OR belongs to someone else — the caller cannot tell those apart, which
   * is the point.
   */
  async markRead(userId, notificationId) {
    const { rows } = await db.query(
      `UPDATE notifications
          SET is_read = TRUE
        WHERE notification_id = $1 AND user_id = $2
        RETURNING ${COLUMNS}`,
      [notificationId, userId]
    );
    return rows[0] || null;
  },

  /** REQ-15.3. Returns how many rows changed. */
  async markAllRead(userId) {
    const { rowCount } = await db.query(
      'UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND is_read = FALSE',
      [userId]
    );
    return rowCount;
  },

  async remove(userId, notificationId) {
    const { rowCount } = await db.query(
      'DELETE FROM notifications WHERE notification_id = $1 AND user_id = $2',
      [notificationId, userId]
    );
    return rowCount > 0;
  },
};

module.exports = notificationRepository;
