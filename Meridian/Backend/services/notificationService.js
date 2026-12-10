const notificationRepository = require('../repositories/notificationRepository');

/**
 * Notifications (SRS 4.15).
 *
 * ── WHY THIS IS A SHARED SERVICE ────────────────────────────────────────
 *
 * REQ-15.1 names four events that must produce a notification: a tailored
 * resume, the end of bulk matching, an email sync, and a sent application
 * email. Before this file existed only ONE of the four was wired up — a
 * private `notify()` helper inside emailSyncService — so three quarters of
 * the requirement was missing and the table filled from a single source.
 *
 * Putting it here means every module calls the same function, the wording
 * stays consistent, and a test can assert on the type strings.
 *
 * ── WHY CREATION NEVER THROWS ───────────────────────────────────────────
 *
 * A notification is a courtesy about work that already succeeded. Failing a
 * resume tailoring run because the row announcing it could not be written
 * would be the wrong trade, so create() swallows and logs. Everything the
 * USER asked for directly — listing, marking read — does throw, because
 * there a silent failure would be a lie on screen.
 */

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

/**
 * The `type` values this app uses. `type` is VARCHAR(50) with no CHECK
 * constraint in SRS 6.1, so this list is a convention rather than something
 * the database enforces — but the frontend picks an icon from it, so an
 * unknown value would silently render the fallback.
 */
const TYPES = Object.freeze({
  RESUME: 'resume',        // REQ-15.1 — resume processed or tailored
  MATCH: 'match',          // REQ-15.1 — bulk matching finished
  EMAIL: 'email',          // REQ-15.1 — sync finished, or an email was sent
  APPLICATION: 'application',
  AUTO_APPLY: 'auto_apply',
  LEAD: 'lead',
  SYSTEM: 'system',
});

const MAX_TITLE = 200;   // VARCHAR(200) in the schema.

const notificationService = {
  TYPES,

  /**
   * REQ-15.1. Never throws — see the header comment.
   * @returns {Promise<object|null>} the created row, or null if it failed.
   */
  async create(userId, { type = TYPES.SYSTEM, title, message = null, link = null }) {
    try {
      if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) return null;
      if (!title || String(title).trim() === '') return null;

      return await notificationRepository.create(Number(userId), {
        type: String(type).slice(0, 50),
        // Truncate rather than let PostgreSQL reject the insert with
        // "value too long for type character varying(200)", which would
        // turn a courtesy into a logged error on every long job title.
        title: String(title).slice(0, MAX_TITLE),
        message: message === null ? null : String(message),
        link,
      });
    } catch (err) {
      console.error(`  Notification insert failed for user ${userId}: ${err.message}`);
      return null;
    }
  },

  /** REQ-15.2. Throws on a database error — SRS 4.15.2 wants that surfaced. */
  async list(userId, { limit = 20, page = 1, unreadOnly = false } = {}) {
    return notificationRepository.list(userId, { limit, page, unreadOnly });
  },

  async unreadCount(userId) {
    return notificationRepository.unreadCount(userId);
  },

  /** REQ-15.3 + REQ-15.4. */
  async markRead(userId, notificationId) {
    const id = Number(notificationId);
    if (!Number.isInteger(id) || id <= 0) {
      throw httpError('notificationId must be a positive integer.', 400);
    }
    const row = await notificationRepository.markRead(userId, id);
    if (!row) {
      // 404 and not 403: telling the user "that one is not yours" would
      // confirm the id exists for somebody else.
      throw httpError('That notification does not exist.', 404);
    }
    const unread = await notificationRepository.unreadCount(userId);
    return { notification: row, unread };
  },

  /** REQ-15.3. SRS 4.15.2 step 3: "sets the unread count to zero". */
  async markAllRead(userId) {
    const changed = await notificationRepository.markAllRead(userId);
    return { marked: changed, unread: 0 };
  },

  async remove(userId, notificationId) {
    const id = Number(notificationId);
    if (!Number.isInteger(id) || id <= 0) {
      throw httpError('notificationId must be a positive integer.', 400);
    }
    const ok = await notificationRepository.remove(userId, id);
    if (!ok) throw httpError('That notification does not exist.', 404);
    const unread = await notificationRepository.unreadCount(userId);
    return { removed: true, unread };
  },
};

module.exports = notificationService;
