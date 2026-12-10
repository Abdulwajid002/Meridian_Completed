const db = require('../config/db');

/**
 * Data Access Layer (DAL) for the jobs table.
 * Parameterised SQL only, per SRS 5.3.
 *
 * REQ-5.2 de-duplication is done with ON CONFLICT (job_url) DO NOTHING rather
 * than a SELECT-then-INSERT. The application-level check would be racy: two
 * concurrent syncs could both find a URL absent and both insert it. The unique
 * index created in migration 004 makes the database the arbiter.
 */

const jobRepository = {
  /**
   * Bulk insert fetched jobs, skipping any URL already stored.
   *
   * Returns { inserted, duplicates } so the sync endpoint can report honestly
   * how much was actually new — which is also how REQ-5.2 gets demonstrated in
   * a viva: sync twice, and the second run inserts zero.
   */
  async insertMany(jobs) {
    if (!jobs || jobs.length === 0) return { inserted: 0, duplicates: 0, rows: [] };

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const inserted = [];
      for (const j of jobs) {
        // One statement per row rather than a single multi-row VALUES list:
        // RETURNING on a multi-row insert with ON CONFLICT DO NOTHING gives
        // back only the inserted rows with no way to tell which input they
        // came from, and the loop runs inside one transaction anyway.
        const result = await client.query(
          `INSERT INTO jobs
             (title, company, location, description, job_url, source,
              company_logo, employment_type, salary, is_remote, posted_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (job_url) DO NOTHING
           RETURNING job_id, title, company, job_url`,
          [
            j.title,
            j.company,
            j.location,
            j.description,
            j.job_url,
            j.source || 'jsearch',
            j.company_logo,
            j.employment_type,
            j.salary,
            j.is_remote,
            j.posted_at,
          ]
        );
        if (result.rows[0]) inserted.push(result.rows[0]);
      }

      await client.query('COMMIT');
      return {
        inserted: inserted.length,
        duplicates: jobs.length - inserted.length,
        rows: inserted,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * REQ-5.3 / REQ-5.4: paginated listing with text search and location filter.
   *
   * `days` defaults to 7 per REQ-5.4; pass null to browse the full history.
   * When a userId and resumeId are given, each row carries that resume's match
   * score if one has been computed (REQ-6.7), so the Jobs page can show scores
   * without a second round trip.
   */
  async findFiltered({
    search = null,
    location = null,
    employmentType = null,
    remoteOnly = false,
    days = 7,
    minScore = null,
    sort = 'recent',
    limit = 20,
    offset = 0,
    userId = null,
    resumeId = null,
  } = {}) {
    const where = [];
    const params = [];
    let n = 0;

    if (search) {
      n += 1;
      params.push(`%${search}%`);
      // Simple ILIKE rather than full-text search: the SRS asks for a text
      // filter, and tsvector indexing is not justified at this data volume.
      where.push(`(j.title ILIKE $${n} OR j.company ILIKE $${n} OR j.description ILIKE $${n})`);
    }

    if (location) {
      n += 1;
      params.push(`%${location}%`);
      where.push(`j.location ILIKE $${n}`);
    }

    if (employmentType) {
      n += 1;
      params.push(employmentType);
      where.push(`j.employment_type = $${n}`);
    }

    if (remoteOnly) {
      where.push('j.is_remote = TRUE');
    }

    if (days !== null && days !== undefined) {
      n += 1;
      params.push(days);
      where.push(`j.fetched_at > NOW() - ($${n} || ' days')::INTERVAL`);
    }

    // The match join is optional so this one query serves both the
    // "browse jobs" and "my matches" views.
    let joinSql = '';
    let scoreSelect = 'NULL::NUMERIC AS match_score, NULL::TEXT AS matched_skills, NULL::TEXT AS missing_skills';

    if (userId && resumeId) {
      n += 1;
      params.push(userId);
      const pUser = n;
      n += 1;
      params.push(resumeId);
      const pResume = n;

      joinSql = `LEFT JOIN job_matches m
                   ON m.job_id = j.job_id
                  AND m.user_id = $${pUser}
                  AND m.resume_id = $${pResume}`;
      scoreSelect = 'm.match_score, m.matched_skills, m.missing_skills';

      if (minScore !== null && minScore !== undefined) {
        n += 1;
        params.push(minScore);
        where.push(`m.match_score >= $${n}`);
      }
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // REQ-6.7: descending score. Jobs with no score sort last rather than
    // first, which is what NULLS LAST buys us.
    const orderSql =
      sort === 'score' && userId && resumeId
        ? 'ORDER BY m.match_score DESC NULLS LAST, j.fetched_at DESC'
        : 'ORDER BY j.fetched_at DESC, j.job_id DESC';

    n += 1;
    params.push(limit);
    const pLimit = n;
    n += 1;
    params.push(offset);
    const pOffset = n;

    const { rows } = await db.query(
      `SELECT j.job_id, j.title, j.company, j.location, j.job_url, j.source,
              j.company_logo, j.employment_type, j.salary, j.is_remote,
              j.posted_at, j.fetched_at,
              LEFT(j.description, 400) AS description_preview,
              ${scoreSelect},
              COUNT(*) OVER() AS total_count
         FROM jobs j
         ${joinSql}
         ${whereSql}
         ${orderSql}
        LIMIT $${pLimit} OFFSET $${pOffset}`,
      params
    );

    // COUNT(*) OVER() gives the unpaginated total in the same query, so
    // pagination needs no second COUNT round trip.
    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    for (const r of rows) delete r.total_count;

    return { jobs: rows, total };
  },

  /** REQ-5.5: full detail of one job, with the active resume's match if any. */
  async findById(jobId, { userId = null, resumeId = null } = {}) {
    if (userId && resumeId) {
      const { rows } = await db.query(
        `SELECT j.*, m.match_score, m.skill_overlap, m.tfidf_score,
                m.matched_skills, m.missing_skills, m.matched_at
           FROM jobs j
           LEFT JOIN job_matches m
             ON m.job_id = j.job_id AND m.user_id = $2 AND m.resume_id = $3
          WHERE j.job_id = $1`,
        [jobId, userId, resumeId]
      );
      return rows[0] || null;
    }

    const { rows } = await db.query('SELECT * FROM jobs WHERE job_id = $1', [jobId]);
    return rows[0] || null;
  },

  /** Jobs needing a score for this resume — drives "match all" (REQ-6.5). */
  async findUnmatchedForResume(userId, resumeId, limit = 200) {
    const { rows } = await db.query(
      `SELECT j.job_id, j.title, j.company, COALESCE(j.description, '') AS description
         FROM jobs j
         LEFT JOIN job_matches m
           ON m.job_id = j.job_id AND m.user_id = $1 AND m.resume_id = $2
        WHERE m.match_id IS NULL
        ORDER BY j.fetched_at DESC
        LIMIT $3`,
      [userId, resumeId, limit]
    );
    return rows;
  },

  /** All stored jobs with their text, for a full re-match. */
  async findAllForMatching(limit = 500) {
    const { rows } = await db.query(
      `SELECT job_id, title, company, COALESCE(description, '') AS description
         FROM jobs
        ORDER BY fetched_at DESC
        LIMIT $1`,
      [limit]
    );
    return rows;
  },

  /**
   * REQ-5.6: remove old job listings.
   *
   * The SRS says "older than three days", which directly contradicts REQ-5.4
   * ("show jobs fetched in the last 7 days by default and let the user browse
   * the full history") — you cannot display a 7-day window from 3 days of
   * retention. This is exposed as an explicit operation with a configurable
   * age and a 30-day default, so nothing is deleted on a schedule until the
   * supervisor resolves the conflict. Jobs with a saved match are never
   * removed, because deleting them would cascade away the user's match history.
   */
  async deleteOlderThan(days = 30) {
    const { rows } = await db.query(
      `DELETE FROM jobs
        WHERE fetched_at < NOW() - ($1 || ' days')::INTERVAL
          AND job_id NOT IN (SELECT DISTINCT job_id FROM job_matches)
        RETURNING job_id`,
      [days]
    );
    return rows.length;
  },

  async countAll() {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE fetched_at > NOW() - INTERVAL '7 days')::int AS last_7_days
         FROM jobs`
    );
    return rows[0];
  },

  /**
   * REQ-5.8: trending skills across stored jobs.
   *
   * Counts how often each of the user's own skills appears in stored job
   * descriptions, and which in-demand terms appear that the resume lacks.
   * Done in SQL with ILIKE rather than by pulling every description into Node.
   */
  async countSkillMentions(skills) {
    if (!skills || skills.length === 0) return [];

    // One row per skill: VALUES + a correlated count keeps this to a single
    // round trip instead of one query per skill.
    const valuesSql = skills.map((_, i) => `($${i + 1})`).join(', ');
    const { rows } = await db.query(
      `WITH s(skill) AS (VALUES ${valuesSql})
       SELECT s.skill,
              (SELECT COUNT(*)::int FROM jobs j
                WHERE j.description ILIKE '%' || s.skill || '%'
                   OR j.title ILIKE '%' || s.skill || '%') AS mentions
         FROM s
        ORDER BY mentions DESC, s.skill`,
      skills
    );
    return rows;
  },
};

module.exports = jobRepository;
