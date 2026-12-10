const axios = require('axios');
const db = require('../config/db');
const resumeRepository = require('../repositories/resumeRepository');
const notificationService = require('./notificationService');

/**
 * Hybrid matching orchestration (SRS 4.6, REQ-6.1 to REQ-6.8).
 *
 * The arithmetic lives in the Python service, where scikit-learn is. This
 * layer decides WHAT to score, calls it, and reads results back for the UI.
 *
 * Unlike resume parsing, matching is awaited rather than fire-and-forget: the
 * user pressed "Match", and they are watching for the result.
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
const MATCH_TIMEOUT_MS = Number(process.env.MATCH_TIMEOUT_MS || 120000);

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseJson(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const matchService = {
  /** REQ-6.5: score the active resume against stored jobs. */
  async runMatching(userId, { jobIds = null, onlyUnmatched = true, limit = 200 } = {}) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    if (!activeResume) {
      throw httpError('No active resume. Upload one and set it active before matching.', 400);
    }

    if (activeResume.status !== 'processed') {
      throw httpError(
        `Your active resume is still being parsed (status: ${activeResume.status}). ` +
          'Matching needs its extracted text — wait for parsing to finish, or upload a PDF with selectable text.',
        409
      );
    }

    let response;
    try {
      response = await axios.post(
        `${AI_SERVICE_URL}/match`,
        {
          user_id: userId,
          resume_id: activeResume.resume_id,
          job_ids: jobIds,
          only_unmatched: onlyUnmatched,
          limit,
        },
        {
          timeout: MATCH_TIMEOUT_MS,
          headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
        }
      );
    } catch (err) {
      // The same failures as resume parsing, with the same specific guidance —
      // a mismatched INTERNAL_API_KEY between the two .env files has already
      // cost real debugging time on this project.
      if (err.response?.status === 401) {
        throw httpError(
          'The AI service rejected our key. INTERNAL_API_KEY in Backend/.env must match the one in freelance-assistant-ai/.env.',
          502
        );
      }
      if (err.response?.data?.detail) {
        throw httpError(err.response.data.detail, err.response.status || 502);
      }
      if (err.code === 'ECONNREFUSED') {
        throw httpError(
          `The AI service is not running at ${AI_SERVICE_URL}. Start it with: cd freelance-assistant-ai && python main.py`,
          503
        );
      }
      if (err.code === 'ECONNABORTED') {
        throw httpError(
          'Matching took too long and timed out. Try matching fewer jobs at once.',
          504
        );
      }
      throw httpError(`Matching failed: ${err.message}`, 502);
    }

    // REQ-15.1 — "create a notification when ... bulk matching ends".
    //
    // The count comes from the AI service's own reply rather than a second
    // query, so the number in the notification is exactly the number the user
    // saw on screen. A notification that says "14 jobs scored" above a page
    // showing 13 is worse than no notification.
    const scored = Number(response.data?.matched ?? 0);
    const strong = Number(response.data?.top_matches ?? 0);
    const average = response.data?.average_score;
    await notificationService.create(userId, {
      type: notificationService.TYPES.MATCH,
      title: scored > 0 ? `${scored} job${scored === 1 ? '' : 's'} scored` : 'Matching finished',
      message:
        scored > 0
          ? `Average score ${average ?? '—'}. ` +
            `${strong} job${strong === 1 ? '' : 's'} scored 60 or above.`
          : 'Matching finished, but no new jobs were scored. Sync more jobs first.',
      link: '/jobs',
    });

    return {
      ...response.data,
      active_resume: {
        resume_id: activeResume.resume_id,
        original_name: activeResume.original_name,
      },
    };
  },

  /** REQ-6.7: the active resume's matches, best first. */
  async getMatches(userId, { minScore = null, limit = 20, page = 1 } = {}) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    // "No resume yet" is an EMPTY STATE, not a bad request.
    //
    // This used to throw a 400, which meant every new user's dashboard fired
    // red errors into the browser console on first load. A 400 says "your
    // request was malformed"; the request was fine, the user simply has
    // nothing yet. Listing endpoints return an empty list.
    if (!activeResume) {
      return {
        matches: [],
        pagination: { page: 1, page_size: Number(limit) || 20, total: 0, total_pages: 1 },
        active_resume: null,
      };
    }

    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(limit) || 20));
    const params = [userId, activeResume.resume_id];
    let scoreFilter = '';

    if (minScore !== null && minScore !== undefined && minScore !== '') {
      params.push(Number(minScore));
      scoreFilter = `AND m.match_score >= $${params.length}`;
    }

    params.push(safeSize, (safePage - 1) * safeSize);

    const { rows } = await db.query(
      `SELECT m.match_id, m.match_score, m.skill_overlap, m.tfidf_score,
              m.matched_skills, m.missing_skills, m.matched_at,
              j.job_id, j.title, j.company, j.location, j.job_url,
              j.employment_type, j.salary, j.is_remote, j.company_logo,
              LEFT(j.description, 400) AS description_preview,
              COUNT(*) OVER() AS total_count
         FROM job_matches m
         JOIN jobs j ON j.job_id = m.job_id
        WHERE m.user_id = $1 AND m.resume_id = $2 ${scoreFilter}
        ORDER BY m.match_score DESC, m.matched_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;

    return {
      matches: rows.map((r) => {
        delete r.total_count;
        return {
          ...r,
          match_score: Number(r.match_score),
          skill_overlap: r.skill_overlap === null ? null : Number(r.skill_overlap),
          tfidf_score: r.tfidf_score === null ? null : Number(r.tfidf_score),
          matched_skills: parseJson(r.matched_skills),
          missing_skills: parseJson(r.missing_skills),
        };
      }),
      pagination: {
        page: safePage,
        page_size: safeSize,
        total,
        total_pages: Math.max(1, Math.ceil(total / safeSize)),
      },
      active_resume: {
        resume_id: activeResume.resume_id,
        original_name: activeResume.original_name,
      },
    };
  },

  /**
   * REQ-6.4 aggregated: which skills are missing most often across matches.
   * This is what turns a score into advice — "learn Docker" rather than "62%".
   */
  async getSkillGaps(userId, { limit = 10 } = {}) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    // Empty state, not an error — see getMatches above.
    if (!activeResume) {
      return { gaps: [], total_matches: 0, active_resume: null };
    }

    const { rows } = await db.query(
      `SELECT skill, COUNT(*)::int AS job_count
         FROM job_matches m,
              LATERAL json_array_elements_text(m.missing_skills::json) AS skill
        WHERE m.user_id = $1 AND m.resume_id = $2
        GROUP BY skill
        ORDER BY job_count DESC, skill
        LIMIT $3`,
      [userId, activeResume.resume_id, Math.min(50, Number(limit) || 10)]
    );

    const { rows: totals } = await db.query(
      'SELECT COUNT(*)::int AS n FROM job_matches WHERE user_id = $1 AND resume_id = $2',
      [userId, activeResume.resume_id]
    );

    const totalMatches = totals[0].n;

    return {
      gaps: rows.map((r) => ({
        skill: r.skill,
        job_count: r.job_count,
        percent: totalMatches > 0 ? Math.round((r.job_count / totalMatches) * 100) : 0,
      })),
      total_matches: totalMatches,
    };
  },

  /** Summary counts for the dashboard. */
  async getMatchStats(userId, resumeId) {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int                                      AS total,
              COALESCE(ROUND(AVG(match_score)), 0)::int          AS average_score,
              COUNT(*) FILTER (WHERE match_score >= 60)::int     AS top_matches,
              COALESCE(MAX(match_score), 0)::numeric             AS best_score
         FROM job_matches
        WHERE user_id = $1 AND resume_id = $2`,
      [userId, resumeId]
    );
    const r = rows[0];
    return { ...r, best_score: Number(r.best_score) };
  },
};

module.exports = matchService;
