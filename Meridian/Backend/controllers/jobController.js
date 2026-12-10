const jobService = require('../services/jobService');

/**
 * Thin HTTP layer for job discovery. Logic lives in jobService.
 */

// @desc    Fetch fresh jobs from JSearch and store them
// @route   POST /api/jobs/sync
// @access  Private
const syncJobs = async (req, res, next) => {
  try {
    const { keyword, location, remote_only, num_pages } = req.body || {};

    const result = await jobService.syncJobs(req.user.user_id, {
      keyword,
      location,
      remoteOnly: remote_only === true || remote_only === 'true',
      numPages: Math.min(3, Math.max(1, Number(num_pages) || 1)),
    });

    const parts = [`Found ${result.fetched} job${result.fetched === 1 ? '' : 's'}`];
    if (result.inserted > 0) parts.push(`${result.inserted} new`);
    if (result.duplicates > 0) parts.push(`${result.duplicates} already saved`);

    return res.status(200).json({
      success: true,
      message: parts.join(', ') + '.',
      ...result,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    List stored jobs with filters and pagination
// @route   GET /api/jobs
// @access  Private
const listJobs = async (req, res, next) => {
  try {
    const result = await jobService.listJobs(req.user.user_id, {
      search: req.query.search || null,
      location: req.query.location || null,
      employmentType: req.query.employment_type || null,
      remoteOnly: req.query.remote_only === 'true',
      days: req.query.days !== undefined ? req.query.days : 7,
      minScore: req.query.min_score ? Number(req.query.min_score) : null,
      sort: req.query.sort === 'score' ? 'score' : 'recent',
      page: req.query.page,
      pageSize: req.query.page_size,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    One job in full
// @route   GET /api/jobs/:id
// @access  Private
const getJob = async (req, res, next) => {
  try {
    const job = await jobService.getJob(req.params.id, req.user.user_id);
    return res.status(200).json({ success: true, job });
  } catch (error) {
    next(error);
  }
};

// @desc    Skill demand across stored jobs (REQ-5.8)
// @route   GET /api/jobs/insights/skills
// @access  Private
const getSkillDemand = async (req, res, next) => {
  try {
    const result = await jobService.getSkillDemand(req.user.user_id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove old listings (REQ-5.6)
// @route   DELETE /api/jobs/cleanup?days=30
// @access  Private
const cleanupOldJobs = async (req, res, next) => {
  try {
    const result = await jobService.cleanupOldJobs(req.query.days);
    return res.status(200).json({
      success: true,
      message: `Removed ${result.removed} job${result.removed === 1 ? '' : 's'} older than ${result.days} days.`,
      ...result,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { syncJobs, listJobs, getJob, getSkillDemand, cleanupOldJobs };
