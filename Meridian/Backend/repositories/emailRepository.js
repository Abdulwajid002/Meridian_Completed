const db = require('../config/db');

/**
 * Synced and sent emails (REQ-10.6 to REQ-10.8, REQ-11.3).
 *
 * As with every repository here, each method filters on user_id (SRS 5.3,
 * BR-1) and there is no findById() that takes an id alone.
 */

// REQ-10.7. 'other' is both a real category and the fallback for a
// classification that failed, which is what the requirement asks for.
const CATEGORIES = ['interview_invite', 'rejection', 'offer', 'action_required', 'other'];

const CATEGORY_LABELS = {
  interview_invite: 'Interview Invite',
  rejection: 'Rejection',
  offer: 'Offer',
  action_required: 'Action Required',
  other: 'Other',
};

const emailRepository = {
  CATEGORIES,
  CATEGORY_LABELS,

  /**
   * Store or refresh one synced email.
   *
   * ON CONFLICT on (user_id, gmail_message_id) makes a re-sync idempotent:
   * syncing twice must not produce two rows for one message. The unique index
   * idx_emails_user_message is what enforces that, and it is per-user rather
   * than global because two users can legitimately receive the same message.
   *
   * The classification fields use COALESCE so that a re-sync which did not
   * classify (the AI was rate limited, say) does not blank out a category
   * that an earlier successful sync established. Losing good data to a
   * partial retry is a worse outcome than a stale summary.
   */
  async upsert({
    userId,
    gmailMessageId,
    threadId = null,
    messageIdHeader = null,
    direction = 'inbound',
    sender = null,
    recipient = null,
    subject = null,
    body = null,
    snippet = null,
    category = null,
    companyName = null,
    summary = null,
    messageDate = null,
  }) {
    const { rows } = await db.query(
      `INSERT INTO emails
          (user_id, gmail_message_id, thread_id, message_id_header, direction,
           sender, recipient, subject, body, snippet,
           category, company_name, summary, message_date, synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
       ON CONFLICT (user_id, gmail_message_id) DO UPDATE SET
          thread_id         = COALESCE(EXCLUDED.thread_id, emails.thread_id),
          message_id_header = COALESCE(EXCLUDED.message_id_header, emails.message_id_header),
          subject           = COALESCE(EXCLUDED.subject, emails.subject),
          body              = COALESCE(EXCLUDED.body, emails.body),
          snippet           = COALESCE(EXCLUDED.snippet, emails.snippet),
          category          = COALESCE(EXCLUDED.category, emails.category),
          company_name      = COALESCE(EXCLUDED.company_name, emails.company_name),
          summary           = COALESCE(EXCLUDED.summary, emails.summary),
          message_date      = COALESCE(EXCLUDED.message_date, emails.message_date),
          synced_at         = NOW()
       RETURNING email_id, gmail_message_id, category, company_name`,
      [
        userId,
        gmailMessageId,
        threadId,
        messageIdHeader,
        direction,
        sender,
        recipient,
        subject,
        body,
        snippet,
        category,
        companyName,
        summary,
        messageDate,
      ]
    );
    return rows[0];
  },

  /** Which of these message ids this user already has, to skip re-fetching. */
  async findExistingIds(userId, gmailMessageIds) {
    if (!gmailMessageIds || gmailMessageIds.length === 0) return new Set();
    const { rows } = await db.query(
      'SELECT gmail_message_id FROM emails WHERE user_id = $1 AND gmail_message_id = ANY($2)',
      [userId, gmailMessageIds]
    );
    return new Set(rows.map((r) => r.gmail_message_id));
  },

  /**
   * REQ-10.8: list with an optional category filter.
   *
   * The LEFT JOIN implements SRS 4.10.2 step 5 — "links an email to a saved
   * application when the company names match". Done at query time rather than
   * stored in a column, so the link appears as soon as either side exists, in
   * whichever order they arrive, and never goes stale.
   *
   * The join is deliberately loose: a recruiter writes from "Acme" while the
   * job board stored "Acme Corporation Pvt Ltd". Matching either direction
   * with ILIKE catches that. It can over-match on a very short company name,
   * which is why the UI presents it as "related application" rather than as a
   * certainty.
   */
  async findFiltered(userId, { category = null, search = null, limit = 25, page = 1 } = {}) {
    const params = [userId];
    const where = ['e.user_id = $1'];

    if (category) {
      params.push(category);
      where.push(`e.category = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(e.subject ILIKE $${params.length} OR e.sender ILIKE $${params.length} OR e.company_name ILIKE $${params.length})`
      );
    }

    params.push(limit, (page - 1) * limit);

    const { rows } = await db.query(
      `SELECT e.email_id, e.gmail_message_id, e.thread_id, e.direction,
              e.sender, e.recipient, e.subject, e.snippet,
              e.category, e.company_name, e.summary,
              e.message_date, e.synced_at,
              LEFT(e.body, 400) AS body_preview,
              linked.proposal_id  AS linked_proposal_id,
              linked.job_title    AS linked_job_title,
              COUNT(*) OVER()     AS total_count
         FROM emails e
         LEFT JOIN LATERAL (
              SELECT p.proposal_id, j.title AS job_title
                FROM proposals p
                JOIN jobs j ON j.job_id = p.job_id
               WHERE p.user_id = e.user_id
                 AND e.company_name IS NOT NULL
                 AND j.company IS NOT NULL
                 AND (j.company ILIKE '%' || e.company_name || '%'
                      OR e.company_name ILIKE '%' || j.company || '%')
               ORDER BY p.updated_at DESC
               LIMIT 1
         ) linked ON TRUE
        WHERE ${where.join(' AND ')}
        ORDER BY e.message_date DESC NULLS LAST, e.email_id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    return {
      items: rows.map((r) => {
        delete r.total_count;
        return r;
      }),
      total,
    };
  },

  async findOneForUser(userId, emailId) {
    const { rows } = await db.query(
      'SELECT * FROM emails WHERE email_id = $1 AND user_id = $2',
      [emailId, userId]
    );
    return rows[0] || null;
  },

  /** Counts per category, for the filter chips. */
  async countsByCategory(userId) {
    const { rows } = await db.query(
      `SELECT COALESCE(category, 'other') AS category, COUNT(*)::int AS n
         FROM emails WHERE user_id = $1 AND direction = 'inbound'
        GROUP BY COALESCE(category, 'other')`,
      [userId]
    );
    const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
    counts.total = 0;
    for (const r of rows) {
      if (r.category in counts) counts[r.category] = r.n;
      counts.total += r.n;
    }
    return counts;
  },

  /** Clears a user's synced inbound mail; sent records are kept. */
  async removeInbound(userId) {
    const { rows } = await db.query(
      "DELETE FROM emails WHERE user_id = $1 AND direction = 'inbound' RETURNING email_id",
      [userId]
    );
    return rows.length;
  },
};

module.exports = emailRepository;
