const crypto = require('crypto');
const db = require('../config/db');

/**
 * WhatsApp job leads (SRS 4.12).
 *
 * NOTE ON SCOPING: unlike every other repository here, these methods are NOT
 * filtered by user_id — and that is correct, not an oversight. SRS 3.5 states
 * "One shared WhatsApp session is used, scanned from one phone", so leads are
 * global in exactly the way the `jobs` table is global. Per-user scoping is
 * applied where it belongs: a lead's MATCH against a resume lives in
 * job_matches, which is user-scoped.
 */

const whatsappLeadRepository = {
  /**
   * Hash used for de-duplication (REQ-12.4).
   *
   * Normalised before hashing, because the same post is rarely byte-identical
   * on its second arrival: a forward adds whitespace, someone retypes it with
   * different capitalisation, a line break moves. Without normalising,
   * de-duplication would only catch literal copy-pastes and the list would
   * fill with the same job five times.
   *
   * Case, whitespace runs and zero-width characters are flattened; everything
   * else is kept, so two genuinely different posts never collide.
   *
   * Hashed over the text ALONE, not the channel — a lead forwarded into three
   * monitored groups is one lead, and the unique index on message_hash is what
   * enforces that.
   */
  hashMessage(text) {
    const normalised = String(text || '')
      .replace(/[​-‍﻿]/g, '') // zero-width characters
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    return crypto.createHash('sha256').update(normalised).digest('hex');
  },

  /**
   * Record a message. Returns null when it is a duplicate (REQ-12.4).
   *
   * ON CONFLICT DO NOTHING plus a null return is what makes the ingestion
   * pipeline idempotent: the caller checks for null and skips the AI call
   * entirely, so a reposted message costs nothing from the daily allowance.
   */
  async insertRaw({ sourceChannel, sourceChannelName, rawText, receivedAt }) {
    const { rows } = await db.query(
      `INSERT INTO whatsapp_jobs
          (source_channel, source_channel_name, message_hash, raw_text, received_at, is_extracted)
       VALUES ($1,$2,$3,$4,$5,false)
       ON CONFLICT (message_hash) DO NOTHING
       RETURNING id, message_hash, received_at`,
      [
        String(sourceChannel).slice(0, 120),
        sourceChannelName ? String(sourceChannelName).slice(0, 200) : null,
        this.hashMessage(rawText),
        rawText,
        receivedAt || new Date(),
      ]
    );
    return rows[0] || null;
  },

  /** Store what extraction produced (REQ-12.5). */
  async saveExtraction(id, { title, company, location, contactEmail, contactPhone, budget, skills, jobId }) {
    const { rows } = await db.query(
      `UPDATE whatsapp_jobs
          SET title = $1, company = $2, location = $3, contact_email = $4,
              contact_phone = $5, budget = $6, skills = $7, job_id = $8,
              is_extracted = true
        WHERE id = $9
        RETURNING id, title, company, contact_email, contact_phone, job_id`,
      [
        title || null,
        company || null,
        location || null,
        contactEmail || null,
        contactPhone || null,
        budget || null,
        skills && skills.length > 0 ? JSON.stringify(skills) : null,
        jobId || null,
        id,
      ]
    );
    return rows[0] || null;
  },

  /**
   * Mark a message as processed but not a job post.
   *
   * SRS 4.12.2's alternate flow says a non-job post is not saved as a job
   * lead. The raw row still has to stay: it is what stops the same piece of
   * chatter being sent to the model again every time someone reposts it.
   * is_extracted = true with no title is how a message is recorded as "looked
   * at, not a job".
   */
  async markNotAJob(id, reason) {
    const { rows } = await db.query(
      `UPDATE whatsapp_jobs
          SET is_extracted = true, title = NULL, company = NULL, job_id = NULL,
              budget = $1
        WHERE id = $2
        RETURNING id`,
      [reason ? `not-a-job: ${String(reason).slice(0, 100)}` : null, id]
    );
    return rows[0] || null;
  },

  /**
   * REQ-12.6: leads ranked by match quality.
   *
   * Only rows that extraction confirmed as job posts are returned — a lead
   * with no title is either chatter or still waiting to be processed, and
   * neither belongs in the user's list.
   *
   * The match score comes from job_matches via the promoted job row, scoped to
   * the calling user. A lead with no score yet sorts after scored ones rather
   * than being hidden, because an unscored lead is still a lead the user may
   * want to act on.
   */
  async findExtracted(userId, { limit = 25, page = 1, minScore = null, search = null } = {}) {
    const params = [userId];
    const where = ['w.is_extracted = true', 'w.title IS NOT NULL'];

    if (minScore !== null && minScore !== undefined) {
      params.push(Number(minScore));
      where.push(`m.match_score >= $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(w.title ILIKE $${params.length} OR w.company ILIKE $${params.length} OR w.raw_text ILIKE $${params.length})`
      );
    }

    params.push(limit, (page - 1) * limit);

    const { rows } = await db.query(
      `SELECT w.id, w.source_channel, w.source_channel_name, w.title, w.company,
              w.location, w.contact_email, w.contact_phone, w.budget, w.skills,
              w.job_id, w.received_at, w.created_at,
              LEFT(w.raw_text, 500) AS raw_preview,
              m.match_score, m.matched_skills, m.missing_skills,
              COUNT(*) OVER() AS total_count
         FROM whatsapp_jobs w
         LEFT JOIN job_matches m
                ON m.job_id = w.job_id AND m.user_id = $1
        WHERE ${where.join(' AND ')}
        ORDER BY m.match_score DESC NULLS LAST, w.received_at DESC NULLS LAST, w.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
    return {
      items: rows.map((r) => {
        delete r.total_count;
        return {
          ...r,
          skills: r.skills ? JSON.parse(r.skills) : [],
          match_score: r.match_score !== null ? Number(r.match_score) : null,
        };
      }),
      total,
    };
  },

  async findOne(id) {
    const { rows } = await db.query('SELECT * FROM whatsapp_jobs WHERE id = $1', [id]);
    return rows[0] || null;
  },

  /** Messages recorded but not yet processed, for a retry after an AI outage. */
  async findPending(limit = 20) {
    const { rows } = await db.query(
      `SELECT id, source_channel, source_channel_name, raw_text, received_at
         FROM whatsapp_jobs
        WHERE is_extracted = false
        ORDER BY created_at ASC
        LIMIT $1`,
      [limit]
    );
    return rows;
  },

  async stats() {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int                                            AS messages_seen,
              COUNT(*) FILTER (WHERE is_extracted)::int                AS processed,
              COUNT(*) FILTER (WHERE is_extracted AND title IS NOT NULL)::int AS leads,
              COUNT(*) FILTER (WHERE NOT is_extracted)::int            AS pending,
              COUNT(*) FILTER (WHERE job_id IS NOT NULL)::int          AS promoted
         FROM whatsapp_jobs`
    );
    return rows[0];
  },

  /** Fixture cleanup for the test suite. */
  async removeByChannel(sourceChannel) {
    const { rows } = await db.query(
      'DELETE FROM whatsapp_jobs WHERE source_channel = $1 RETURNING id',
      [sourceChannel]
    );
    return rows.length;
  },
};

module.exports = whatsappLeadRepository;
