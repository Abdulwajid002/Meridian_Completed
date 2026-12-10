const jobRepository = require('../repositories/jobRepository');
const resumeRepository = require('../repositories/resumeRepository');
const jsearch = require('./jsearchClient');

/**
 * Job discovery business logic (SRS 4.5, REQ-5.1 to REQ-5.8).
 */

const MAX_SKILLS_IN_QUERY = 4;
const DEFAULT_DAYS = 7; // REQ-5.4

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseSkills(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * REQ-5.1: build the search query from the active resume's skills.
 *
 * Only the first few skills are used. A query listing twenty skills matches
 * nothing on JSearch — the API treats it as one long phrase, not an OR — so
 * a focused query returns far better results than an exhaustive one.
 */
function buildQuery({ skills = [], keyword = null, location = null }) {
  if (keyword && keyword.trim()) {
    const base = keyword.trim();
    return location ? `${base} jobs in ${location}` : `${base} jobs`;
  }

  if (skills.length === 0) {
    return location ? `software developer jobs in ${location}` : 'software developer jobs';
  }

  const top = skills.slice(0, MAX_SKILLS_IN_QUERY).join(' ');
  return location ? `${top} developer jobs in ${location}` : `${top} developer jobs`;
}

const jobService = {
  buildQuery,

  /**
   * REQ-5.1 / REQ-5.2: fetch from JSearch and store, skipping duplicates.
   */
  async syncJobs(userId, { keyword = null, location = null, remoteOnly = false, numPages = 1 } = {}) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    // BR-2: discovery is driven by the active resume. Without one we can still
    // search, but only if the user typed a keyword themselves.
    const skills = activeResume
      ? [...parseSkills(activeResume.extracted_skills), ...parseSkills(activeResume.manual_skills)]
      : [];

    if (!activeResume && !keyword) {
      throw httpError(
        'Upload and activate a resume first, or type a keyword to search with.',
        400
      );
    }

    const query = buildQuery({ skills, keyword, location });

    let result;
    try {
      result = await jsearch.fetchJobs({ query, remoteOnly, numPages });
    } catch (err) {
      // REQ-5.7: surface the specific reason rather than a generic failure.
      if (err instanceof jsearch.JSearchError) {
        const wrapped = httpError(err.message, err.statusCode);
        wrapped.kind = err.kind;
        throw wrapped;
      }
      throw err;
    }

    const { inserted, duplicates } = await jobRepository.insertMany(result.jobs);

    return {
      query,
      mode: result.mode, // 'live' or 'mock' — never pretend fixtures are real
      fetched: result.jobs.length,
      raw_count: result.raw_count,
      inserted,
      duplicates,
      skills_used: skills.slice(0, MAX_SKILLS_IN_QUERY),
      active_resume: activeResume
        ? { resume_id: activeResume.resume_id, original_name: activeResume.original_name }
        : null,
    };
  },

  /** REQ-5.3 / REQ-5.4: browse stored jobs with filters and pagination. */
  async listJobs(userId, options = {}) {
    const {
      search = null,
      location = null,
      employmentType = null,
      remoteOnly = false,
      days = DEFAULT_DAYS,
      minScore = null,
      sort = 'recent',
      page = 1,
      pageSize = 20,
    } = options;

    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));

    const activeResume = await resumeRepository.findActiveByUserId(userId);

    const { jobs, total } = await jobRepository.findFiltered({
      search,
      location,
      employmentType,
      remoteOnly,
      // `days=0` or 'all' means browse the full history (REQ-5.4).
      days: days === 'all' || Number(days) === 0 ? null : Number(days),
      minScore,
      sort,
      limit: safeSize,
      offset: (safePage - 1) * safeSize,
      userId,
      resumeId: activeResume ? activeResume.resume_id : null,
    });

    return {
      jobs: jobs.map((j) => ({
        ...j,
        match_score: j.match_score === null ? null : Number(j.match_score),
        matched_skills: parseSkills(j.matched_skills),
        missing_skills: parseSkills(j.missing_skills),
      })),
      pagination: {
        page: safePage,
        page_size: safeSize,
        total,
        total_pages: Math.max(1, Math.ceil(total / safeSize)),
        has_next: safePage * safeSize < total,
      },
      active_resume: activeResume
        ? { resume_id: activeResume.resume_id, original_name: activeResume.original_name }
        : null,
    };
  },

  /** REQ-5.5: full detail of one job. */
  async getJob(jobId, userId) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    const job = await jobRepository.findById(jobId, {
      userId,
      resumeId: activeResume ? activeResume.resume_id : null,
    });

    if (!job) throw httpError('Job not found', 404);

    return {
      ...job,
      match_score: job.match_score === null || job.match_score === undefined ? null : Number(job.match_score),
      skill_overlap: job.skill_overlap === null || job.skill_overlap === undefined ? null : Number(job.skill_overlap),
      tfidf_score: job.tfidf_score === null || job.tfidf_score === undefined ? null : Number(job.tfidf_score),
      matched_skills: parseSkills(job.matched_skills),
      missing_skills: parseSkills(job.missing_skills),
    };
  },

  /**
   * REQ-5.8: which of the user's skills are in demand, and what they lack.
   */
  async getSkillDemand(userId) {
    const activeResume = await resumeRepository.findActiveByUserId(userId);

    // Empty state, not an error: a GET that lists things returns an empty
    // list when there is nothing, rather than a 400 that paints the browser
    // console red for every brand-new user.
    if (!activeResume) {
      return {
        skills: [],
        total_jobs: 0,
        active_resume: null,
        message: 'Upload and activate a resume to see which of your skills are in demand.',
      };
    }

    const skills = [
      ...parseSkills(activeResume.extracted_skills),
      ...parseSkills(activeResume.manual_skills),
    ];

    if (skills.length === 0) {
      return { skills: [], total_jobs: 0, message: 'No skills extracted from the active resume yet.' };
    }

    const counts = await jobRepository.countSkillMentions(skills);
    const { total } = await jobRepository.countAll();

    return {
      skills: counts.map((c) => ({
        skill: c.skill,
        mentions: c.mentions,
        percent: total > 0 ? Math.round((c.mentions / total) * 100) : 0,
      })),
      total_jobs: total,
    };
  },

  /**
   * REQ-5.6: remove old listings.
   *
   * The SRS says "older than three days", which contradicts REQ-5.4's 7-day
   * default view — you cannot show a 7-day window from 3 days of retention.
   * This is an explicit operation with a 30-day default, not a scheduled job,
   * so nothing is deleted until the supervisor resolves the conflict. Jobs
   * that have a saved match are never removed, since deleting them would
   * cascade away the user's match history.
   */
  async cleanupOldJobs(days = 30) {
    const removed = await jobRepository.deleteOlderThan(Number(days) || 30);
    return { removed, days: Number(days) || 30 };
  },
};

module.exports = jobService;
