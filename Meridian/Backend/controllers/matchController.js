const matchService = require('../services/matchService');

// @desc    Score the active resume against stored jobs (REQ-6.5)
// @route   POST /api/matches/run
// @access  Private
const runMatching = async (req, res, next) => {
  try {
    const { job_ids, only_unmatched, limit } = req.body || {};

    const result = await matchService.runMatching(req.user.user_id, {
      jobIds: Array.isArray(job_ids) && job_ids.length > 0 ? job_ids.map(Number) : null,
      // Default true so repeat clicks are cheap; pass false to re-score everything.
      onlyUnmatched: only_unmatched !== false,
      limit: Math.min(1000, Math.max(1, Number(limit) || 200)),
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    List matches for the active resume, best first (REQ-6.7)
// @route   GET /api/matches
// @access  Private
const listMatches = async (req, res, next) => {
  try {
    const result = await matchService.getMatches(req.user.user_id, {
      minScore: req.query.min_score,
      limit: req.query.page_size,
      page: req.query.page,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Most frequently missing skills across matches (REQ-6.4)
// @route   GET /api/matches/gaps
// @access  Private
const listSkillGaps = async (req, res, next) => {
  try {
    const result = await matchService.getSkillGaps(req.user.user_id, {
      limit: req.query.limit,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

module.exports = { runMatching, listMatches, listSkillGaps };
