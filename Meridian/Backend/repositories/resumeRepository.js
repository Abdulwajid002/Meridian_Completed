const db = require('../config/db');

/**
 * Data Access Layer (DAL) for the resumes table.
 * Parameterised SQL only, per SRS 5.3.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. createActiveResume() replaces the old deactivateAllForUser() +
 *    createResume() pair with one transaction. As two statements they could
 *    interleave with a concurrent upload and produce two active resumes —
 *    which the new partial unique index now rejects outright, so the
 *    transaction is what keeps the request from failing.
 *
 * 2. setActiveResume() and deleteById() now take userId and filter on it.
 *    They previously accepted a bare resumeId, so the ownership check lived
 *    entirely in the service layer. SRS 5.3 requires every query to be
 *    filtered by the user id from the JWT — defence in depth, so a future
 *    caller that forgets to check cannot touch another user's row.
 *
 * 3. manual_skills is selected everywhere extracted_skills is, backing the
 *    "add a skill to" half of REQ-4.7.
 */

const resumeRepository = {
  /**
   * Insert a new resume as the active one and deactivate the rest, atomically.
   * Order matters: deactivate first, or the partial unique index on
   * (user_id) WHERE is_active rejects the insert.
   */
  async createActiveResume({ user_id, file_path, original_name }) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      await client.query('UPDATE resumes SET is_active = FALSE WHERE user_id = $1', [user_id]);

      const result = await client.query(
        `INSERT INTO resumes (user_id, file_path, original_name, status, is_active)
         VALUES ($1, $2, $3, 'pending', TRUE)
         RETURNING resume_id, original_name, status, is_active, uploaded_at`,
        [user_id, file_path, original_name]
      );

      await client.query('COMMIT');
      return result.rows[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  async findByUserId(userId) {
    const result = await db.query(
      `SELECT resume_id, original_name, status, is_active, uploaded_at,
              extracted_skills, manual_skills
         FROM resumes
        WHERE user_id = $1
        ORDER BY uploaded_at DESC`,
      [userId]
    );
    return result.rows;
  },

  async findByIdAndUserId(resumeId, userId) {
    const result = await db.query(
      `SELECT resume_id, user_id, original_name, status, is_active, uploaded_at,
              extracted_skills, manual_skills, file_path,
              COALESCE(raw_text, '') AS raw_text
         FROM resumes
        WHERE resume_id = $1 AND user_id = $2`,
      [resumeId, userId]
    );
    return result.rows[0] || null;
  },

  /** BR-2: matching and generation always use the active resume. */
  async findActiveByUserId(userId) {
    const result = await db.query(
      `SELECT resume_id, original_name, status, uploaded_at,
              extracted_skills, manual_skills,
              COALESCE(raw_text, '') AS raw_text
         FROM resumes
        WHERE user_id = $1 AND is_active = TRUE
        LIMIT 1`,
      [userId]
    );
    return result.rows[0] || null;
  },

  /** Make one resume active and every other one inactive, atomically. */
  async setActiveResume(resumeId, userId) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        'UPDATE resumes SET is_active = FALSE WHERE user_id = $1 AND resume_id <> $2',
        [userId, resumeId]
      );

      const result = await client.query(
        `UPDATE resumes
            SET is_active = TRUE
          WHERE resume_id = $1 AND user_id = $2
          RETURNING resume_id, original_name, is_active`,
        [resumeId, userId]
      );

      await client.query('COMMIT');
      return result.rows[0] || null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /** REQ-4.9: record a processing failure so the UI can surface it. */
  async updateStatus(resumeId, status) {
    const result = await db.query(
      `UPDATE resumes SET status = $1 WHERE resume_id = $2
        RETURNING resume_id, status`,
      [status, resumeId]
    );
    return result.rows[0] || null;
  },

  /** REQ-4.7: persist user-added skills as a JSON array in TEXT. */
  async updateManualSkills(resumeId, userId, skills) {
    const result = await db.query(
      `UPDATE resumes
          SET manual_skills = $1
        WHERE resume_id = $2 AND user_id = $3
        RETURNING resume_id, manual_skills`,
      [JSON.stringify(skills), resumeId, userId]
    );
    return result.rows[0] || null;
  },

  async deleteById(resumeId, userId) {
    const result = await db.query(
      'DELETE FROM resumes WHERE resume_id = $1 AND user_id = $2 RETURNING resume_id',
      [resumeId, userId]
    );
    return result.rows[0] || null;
  },

  async findLatestByUserId(userId) {
    const result = await db.query(
      `SELECT resume_id
         FROM resumes
        WHERE user_id = $1
        ORDER BY uploaded_at DESC
        LIMIT 1`,
      [userId]
    );
    return result.rows[0] || null;
  },

  /** Counts for the dashboard, so it can show real numbers instead of mock ones. */
  async getStatsForUser(userId) {
    const result = await db.query(
      `SELECT COUNT(*)::int                                          AS total,
              COUNT(*) FILTER (WHERE status = 'processed')::int       AS processed,
              COUNT(*) FILTER (WHERE status = 'pending')::int         AS pending,
              COUNT(*) FILTER (WHERE status = 'failed')::int          AS failed
         FROM resumes
        WHERE user_id = $1`,
      [userId]
    );
    return result.rows[0];
  },
};

module.exports = resumeRepository;
