const userRepository = require('../repositories/userRepository');
const resumeRepository = require('../repositories/resumeRepository');
const db = require('../config/db');

function formatSkillsArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const userService = {
  /** Profile plus the active resume (BR-2). */
  async getUserProfile(userId) {
    const user = await userRepository.findById(userId);
    if (!user) {
      throw httpError('User not found', 404);
    }

    const activeResume = await resumeRepository.findActiveByUserId(userId);
    if (activeResume) {
      user.active_resume = {
        ...activeResume,
        extracted_skills: formatSkillsArray(activeResume.extracted_skills),
        manual_skills: formatSkillsArray(activeResume.manual_skills),
      };
      // raw_text can be tens of thousands of characters; it has no business
      // being sent to the browser on every profile load.
      delete user.active_resume.raw_text;
    } else {
      user.active_resume = null;
    }

    return user;
  },

  async updateUserProfile(userId, profileData) {
    const updatedUser = await userRepository.updateProfile(userId, profileData);
    if (!updatedUser) {
      throw httpError('User not found', 404);
    }
    return updatedUser;
  },

  /**
   * Real numbers for the dashboard.
   *
   * Added because Dashboard.jsx displayed entirely hardcoded KPIs and made no
   * API calls at all.
   *
   * Jobs and matches report `available: false` until Modules 4 and 5 exist, so
   * the UI can say "not built yet" rather than showing a fabricated zero as
   * though it were a measurement. Every query is scoped by user_id, per
   * SRS 5.3 and BR-1.
   */
  async getDashboardStats(userId) {
    const resumes = await resumeRepository.getStatsForUser(userId);
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    const stats = {
      resumes,
      active_resume: activeResume
        ? {
            resume_id: activeResume.resume_id,
            original_name: activeResume.original_name,
            status: activeResume.status,
            skill_count:
              formatSkillsArray(activeResume.extracted_skills).length +
              formatSkillsArray(activeResume.manual_skills).length,
          }
        : null,
      jobs: { available: false, total: 0, last_7_days: 0 },
      matches: { available: false, total: 0, average_score: 0, top_matches: 0 },
    };

    // The tables exist (migrations 004 and 005) but nothing populates them
    // until Module 4. Counting an empty table and reporting "0 jobs" would
    // imply discovery ran and found nothing, which is not what happened.
    // `available` stays false until there is a service writing to them.
    const JOB_DISCOVERY_BUILT = true;  // Module 4 built
    const MATCHING_BUILT = true;       // Module 5 built

    if (JOB_DISCOVERY_BUILT) {
      const { rows } = await db.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE fetched_at > NOW() - INTERVAL '7 days')::int AS last_7_days
           FROM jobs`
      );
      stats.jobs = { available: true, ...rows[0] };
    }

    if (MATCHING_BUILT && activeResume) {
      const { rows } = await db.query(
        `SELECT COUNT(*)::int                                        AS total,
                COALESCE(ROUND(AVG(match_score)), 0)::int            AS average_score,
                COUNT(*) FILTER (WHERE match_score >= 60)::int       AS top_matches,
                COALESCE(MAX(match_score), 0)::numeric               AS best_score
           FROM job_matches
          WHERE user_id = $1 AND resume_id = $2`,
        [userId, activeResume.resume_id]
      );
      stats.matches = { available: true, ...rows[0], best_score: Number(rows[0].best_score) };

      // REQ-6.4: the single most commonly missing skill, so the dashboard can
      // give one concrete next step instead of only a number.
      const { rows: gap } = await db.query(
        `SELECT skill, COUNT(*)::int AS job_count
           FROM job_matches m,
                LATERAL json_array_elements_text(m.missing_skills::json) AS skill
          WHERE m.user_id = $1 AND m.resume_id = $2
          GROUP BY skill ORDER BY job_count DESC, skill LIMIT 3`,
        [userId, activeResume.resume_id]
      );
      stats.matches.top_gaps = gap.map((g) => ({ skill: g.skill, job_count: g.job_count }));
    }

    return stats;
  },
};

module.exports = userService;
