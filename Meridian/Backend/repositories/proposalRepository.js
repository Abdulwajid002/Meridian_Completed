const db = require('../config/db');

/**
 * Saved application items (SRS 4.9, REQ-9.1 to REQ-9.5).
 *
 * Every method takes userId and every query filters on it. SRS 5.3 requires
 * it — "Every database query shall be filtered by the user ID from the JWT" —
 * and BR-1 states it as a business rule. That is why there is no
 * findById(id) here: a repository method that can fetch a row by primary key
 * alone is the exact shape that leaks another user's data the first time a
 * controller forgets a check. The id and the owner always travel together.
 */

const ALLOWED_STATUSES = ['draft', 'sent', 'interviewing', 'archived'];
const ALLOWED_TYPES = ['cover_letter', 'proposal', 'tailored_resume', 'application_kit'];

const proposalRepository = {
  ALLOWED_STATUSES,
  ALLOWED_TYPES,

  /** REQ-9.1: save a generated item. Called only when the user clicks Save. */
  async create({ userId, jobId, proposalType, proposalText, modelUsed = null, isMock = false }) {
    const { rows } = await db.query(
      `INSERT INTO proposals
          (user_id, job_id, proposal_type, proposal_text, status, model_used, is_mock)
       VALUES ($1, $2, $3, $4, 'draft', $5, $6)
       RETURNING proposal_id, user_id, job_id, proposal_type, proposal_text,
                 status, model_used, is_mock, created_at, updated_at`,
      [userId, jobId, proposalType, proposalText, modelUsed, isMock]
    );
    return rows[0];
  },

  /**
   * REQ-9.4: search by job title or company, filter by type and status.
   *
   * Title and company are not columns on proposals — they live on jobs — so
   * the search runs over the LEFT JOIN. It is a LEFT join rather than an inner
   * one because job_id is ON DELETE SET NULL: a saved draft must survive its
   * job being cleaned up, otherwise the user's own work disappears when the
   * job cache is pruned.
   */
  async findFiltered(userId, { type = null, status = null, search = null, limit = 20, page = 1 } = {}) {
    const params = [userId];
    const where = ['p.user_id = $1'];

    if (type) {
      params.push(type);
      where.push(`p.proposal_type = $${params.length}`);
    }
    if (status) {
      params.push(status);
      where.push(`p.status = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      where.push(`(j.title ILIKE $${params.length} OR j.company ILIKE $${params.length})`);
    }

    params.push(limit, (page - 1) * limit);

    const { rows } = await db.query(
      `SELECT p.proposal_id, p.job_id, p.proposal_type, p.status,
              p.model_used, p.is_mock, p.created_at, p.updated_at,
              LEFT(p.proposal_text, 300) AS preview,
              LENGTH(p.proposal_text)    AS text_length,
              j.title AS job_title, j.company AS job_company, j.job_url,
              COUNT(*) OVER() AS total_count
         FROM proposals p
         LEFT JOIN jobs j ON j.job_id = p.job_id
        WHERE ${where.join(' AND ')}
        ORDER BY p.updated_at DESC, p.proposal_id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    return {
      items: rows.map((r) => {
        delete r.total_count;
        return { ...r, text_length: Number(r.text_length) };
      }),
      total,
    };
  },

  /** Full text of one saved item, scoped to its owner. */
  async findOneForUser(userId, proposalId) {
    const { rows } = await db.query(
      `SELECT p.*, j.title AS job_title, j.company AS job_company, j.job_url
         FROM proposals p
         LEFT JOIN jobs j ON j.job_id = p.job_id
        WHERE p.proposal_id = $1 AND p.user_id = $2`,
      [proposalId, userId]
    );
    return rows[0] || null;
  },

  /** REQ-7.5: the user edits the text after generation. */
  async updateText(userId, proposalId, proposalText) {
    const { rows } = await db.query(
      `UPDATE proposals
          SET proposal_text = $1, updated_at = NOW()
        WHERE proposal_id = $2 AND user_id = $3
        RETURNING proposal_id, proposal_type, status, updated_at`,
      [proposalText, proposalId, userId]
    );
    return rows[0] || null;
  },

  /**
   * REQ-9.2: move an item through the lifecycle, recording the time.
   *
   * updated_at is the record of when the status changed (REQ-9.2's "record the
   * time of each change"). A full audit trail of every transition would need
   * its own table, which SRS 6.1 does not define — noted in the changelog as
   * a limitation rather than quietly inventing a table.
   */
  async updateStatus(userId, proposalId, status) {
    const { rows } = await db.query(
      `UPDATE proposals
          SET status = $1, updated_at = NOW()
        WHERE proposal_id = $2 AND user_id = $3
        RETURNING proposal_id, proposal_type, status, updated_at`,
      [status, proposalId, userId]
    );
    return rows[0] || null;
  },

  /** REQ-9.5: delete a saved item. */
  async remove(userId, proposalId) {
    const { rows } = await db.query(
      'DELETE FROM proposals WHERE proposal_id = $1 AND user_id = $2 RETURNING proposal_id',
      [proposalId, userId]
    );
    return rows[0] || null;
  },

  /** Counts per status, for the Studio header and the dashboard. */
  async countsByStatus(userId) {
    const { rows } = await db.query(
      `SELECT status, COUNT(*)::int AS n
         FROM proposals WHERE user_id = $1 GROUP BY status`,
      [userId]
    );
    const counts = { draft: 0, sent: 0, interviewing: 0, archived: 0, total: 0 };
    for (const r of rows) {
      if (r.status in counts) counts[r.status] = r.n;
      counts.total += r.n;
    }
    return counts;
  },
};

module.exports = proposalRepository;
