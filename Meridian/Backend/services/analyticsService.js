const db = require('../config/db');
const resumeRepository = require('../repositories/resumeRepository');
const matchService = require('./matchService');

/**
 * Analytics and skill gaps — SRS 4.16 (REQ-16.1 … REQ-16.5).
 *
 * ── WHY EVERYTHING IS ONE REQUEST ───────────────────────────────────────
 *
 * The page shows four things that must agree with each other: a score
 * distribution, the ranked opportunities drawn from the same scores, the
 * missing skills aggregated across those same matches, and application
 * counts. Fetching them from four endpoints means four round trips and four
 * chances for the numbers on screen to come from different moments — a chart
 * saying "12 matches" above a list built from 13. One call, one snapshot.
 *
 * ── WHY THE BUCKETS ARE FIXED ───────────────────────────────────────────
 *
 * REQ-16.1 asks for a distribution, not a histogram with computed bin
 * widths. Fixed 20-point bands mean the chart's shape is comparable between
 * two users and between two runs for the same user; a dynamic bin width
 * would redraw the same data into a different-looking chart every time a
 * score crossed a boundary.
 *
 * ── EMPTY STATE (REQ-16.5) ──────────────────────────────────────────────
 *
 * No resume and no matches is the normal state of a new account, not an
 * error. Every section returns its empty shape with `available: false` and a
 * `next_step` string the page can show, so the UI never has to guess what to
 * tell a user with no data.
 */

/** Fixed 20-point bands. `min` inclusive, `max` inclusive. */
const BANDS = [
  { label: '0–19', min: 0, max: 19 },
  { label: '20–39', min: 20, max: 39 },
  { label: '40–59', min: 40, max: 59 },
  { label: '60–79', min: 60, max: 79 },
  { label: '80–100', min: 80, max: 100 },
];

/** BR-4: a saved item has one of exactly these four statuses. */
const PROPOSAL_STATUSES = ['draft', 'sent', 'interviewing', 'archived'];

const analyticsService = {
  BANDS,
  PROPOSAL_STATUSES,

  /**
   * Everything the Analytics page and the dashboard widgets need.
   * REQ-16.1 through REQ-16.5.
   */
  async overview(userId, { topLimit = 10, skillLimit = 10 } = {}) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    // Applications do not depend on a resume, so they are counted either way
    // — a user may have saved documents before setting a resume active.
    const applications = await this.applicationCounts(userId);

    if (!activeResume) {
      return {
        active_resume: null,
        score_distribution: emptyDistribution(),
        top_opportunities: { available: false, items: [], next_step: 'Upload a resume and set it active.' },
        skill_gaps: { available: false, gaps: [], total_matches: 0, next_step: 'Upload a resume and set it active.' },
        applications,
        generated_at: new Date().toISOString(),
      };
    }

    const resumeId = activeResume.resume_id;

    const [distribution, top, gaps] = await Promise.all([
      this.scoreDistribution(userId, resumeId),
      this.topOpportunities(userId, resumeId, topLimit),
      matchService.getSkillGaps(userId, { limit: skillLimit }),
    ]);

    return {
      active_resume: {
        resume_id: resumeId,
        original_name: activeResume.original_name,
        status: activeResume.status,
      },
      score_distribution: distribution,
      top_opportunities: top,
      skill_gaps: {
        available: (gaps.gaps || []).length > 0,
        gaps: gaps.gaps || [],
        total_matches: gaps.total_matches || 0,
        next_step:
          (gaps.gaps || []).length > 0
            ? null
            : 'Run matching on the Jobs page to see which skills employers ask for most.',
      },
      applications,
      generated_at: new Date().toISOString(),
    };
  },

  /**
   * REQ-16.1.
   *
   * The bands are generated in SQL from a VALUES list rather than counted in
   * JavaScript, so a band with no matches still comes back as zero instead of
   * disappearing from the chart. A chart that silently drops its empty
   * columns misreads as "nothing scored below 60" when the truth is
   * "nothing scored below 60 YET".
   */
  async scoreDistribution(userId, resumeId) {
    const { rows } = await db.query(
      `WITH bands(label, lo, hi, sort) AS (
         VALUES ('0–19', 0, 19, 1),
                ('20–39', 20, 39, 2),
                ('40–59', 40, 59, 3),
                ('60–79', 60, 79, 4),
                ('80–100', 80, 100, 5)
       )
       SELECT b.label,
              b.lo,
              b.hi,
              COUNT(m.match_id)::int AS count
         FROM bands b
         LEFT JOIN job_matches m
                ON m.user_id = $1
               AND m.resume_id = $2
               AND m.match_score >= b.lo
               AND m.match_score <= b.hi
        GROUP BY b.label, b.lo, b.hi, b.sort
        ORDER BY b.sort`,
      [userId, resumeId]
    );

    const { rows: agg } = await db.query(
      `SELECT COUNT(*)::int                             AS total,
              COALESCE(ROUND(AVG(match_score)), 0)::int AS average,
              COALESCE(MAX(match_score), 0)::numeric    AS best
         FROM job_matches
        WHERE user_id = $1 AND resume_id = $2`,
      [userId, resumeId]
    );

    const total = agg[0].total;

    return {
      available: total > 0,
      total,
      average: agg[0].average,
      best: Number(agg[0].best),
      bands: rows.map((r) => ({
        label: r.label,
        min: r.lo,
        max: r.hi,
        count: r.count,
        percent: total > 0 ? Math.round((r.count / total) * 100) : 0,
      })),
      next_step: total > 0 ? null : 'Run matching on the Jobs page to score your resume against jobs.',
    };
  },

  /**
   * REQ-16.2. Ranked by score, with enough detail to act on — the company,
   * where it is, and whether an application has already been saved for it,
   * so the list does not keep recommending a job the user already applied to.
   */
  async topOpportunities(userId, resumeId, limit = 10) {
    const take = Math.min(50, Math.max(1, Number(limit) || 10));

    const { rows } = await db.query(
      `SELECT m.job_id,
              m.match_score,
              m.skill_overlap,
              m.tfidf_score,
              m.matched_skills,
              m.missing_skills,
              j.title,
              -- The column is "company", not "company_name" (migration 004).
              -- Aliased so the API shape stays consistent with the rest of
              -- the app, which calls it company_name everywhere else.
              -- (Plain double quotes here: a backtick inside a JS template
              -- literal would end the literal.)
              j.company AS company_name,
              j.location,
              j.job_url,
              j.posted_at,
              (SELECT COUNT(*)::int FROM proposals p
                WHERE p.user_id = m.user_id AND p.job_id = m.job_id) AS saved_documents
         FROM job_matches m
         JOIN jobs j ON j.job_id = m.job_id
        WHERE m.user_id = $1 AND m.resume_id = $2
        ORDER BY m.match_score DESC, j.posted_at DESC NULLS LAST, m.job_id
        LIMIT $3`,
      [userId, resumeId, take]
    );

    return {
      available: rows.length > 0,
      items: rows.map((r) => ({
        job_id: r.job_id,
        title: r.title,
        company_name: r.company_name,
        location: r.location,
        job_url: r.job_url,
        posted_at: r.posted_at,
        match_score: Number(r.match_score),
        skill_overlap: r.skill_overlap === null ? null : Number(r.skill_overlap),
        tfidf_score: r.tfidf_score === null ? null : Number(r.tfidf_score),
        matched_skills: safeArray(r.matched_skills),
        missing_skills: safeArray(r.missing_skills),
        saved_documents: r.saved_documents,
      })),
      next_step: rows.length > 0 ? null : 'Run matching on the Jobs page to rank jobs against your resume.',
    };
  },

  /**
   * REQ-16.4. Every BR-4 status appears even at zero, for the same reason
   * the empty score bands do: a missing "interviewing: 0" reads as a bug.
   */
  async applicationCounts(userId) {
    const { rows } = await db.query(
      `WITH statuses(status, sort) AS (
         VALUES ('draft', 1), ('sent', 2), ('interviewing', 3), ('archived', 4)
       )
       SELECT s.status,
              COUNT(p.proposal_id)::int AS count
         FROM statuses s
         LEFT JOIN proposals p
                ON p.user_id = $1 AND p.status = s.status
        GROUP BY s.status, s.sort
        ORDER BY s.sort`,
      [userId]
    );

    const { rows: byType } = await db.query(
      `SELECT proposal_type, COUNT(*)::int AS count
         FROM proposals
        WHERE user_id = $1
        GROUP BY proposal_type
        ORDER BY count DESC, proposal_type`,
      [userId]
    );

    const total = rows.reduce((sum, r) => sum + r.count, 0);

    return {
      available: total > 0,
      total,
      by_status: rows.map((r) => ({
        status: r.status,
        count: r.count,
        percent: total > 0 ? Math.round((r.count / total) * 100) : 0,
      })),
      by_type: byType.map((r) => ({ type: r.proposal_type, count: r.count })),
      next_step: total > 0 ? null : 'Generate a cover letter in Application Studio to start tracking applications.',
    };
  },
};

/** matched_skills / missing_skills are TEXT holding JSON. Never trust them. */
function safeArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function emptyDistribution() {
  return {
    available: false,
    total: 0,
    average: 0,
    best: 0,
    bands: BANDS.map((b) => ({ label: b.label, min: b.min, max: b.max, count: 0, percent: 0 })),
    next_step: 'Upload a resume and set it active, then run matching.',
  };
}

module.exports = analyticsService;
