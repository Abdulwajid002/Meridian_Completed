const analyticsService = require('../services/analyticsService');
const junniService = require('../services/junniService');

/**
 * SRS 4.16's exception flow specifies the wording: "The system shows
 * 'System temporarily unavailable. Please try again later.'" That exact
 * string is produced here rather than letting a raw PostgreSQL message such
 * as `relation "job_matches" does not exist` reach the page.
 *
 * The real error is still logged, because the user's screen is not the place
 * to debug a database, but the terminal is.
 */
const UNAVAILABLE = 'System temporarily unavailable. Please try again later.';

// @desc    Score distribution, top opportunities, skill gaps, application counts
// @route   GET /api/analytics
// @access  Private
// @req     REQ-16.1, REQ-16.2, REQ-16.3, REQ-16.4, REQ-16.5
const overview = async (req, res, next) => {
  try {
    const data = await analyticsService.overview(req.user.user_id, {
      topLimit: req.query.top_limit,
      skillLimit: req.query.skill_limit,
    });
    return res.status(200).json({ success: true, ...data });
  } catch (error) {
    console.error(`  Analytics failed for user ${req.user.user_id}: ${error.message}`);
    return res.status(503).json({ success: false, message: UNAVAILABLE });
  }
};

// @desc    Ask Junni a question about your own data (REQ-14.1 … REQ-14.5)
// @route   POST /api/junni/ask
// @access  Private
const ask = async (req, res, next) => {
  try {
    const { question, history } = req.body || {};
    const result = await junniService.ask(req.user.user_id, { question, history });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

module.exports = { overview, ask, UNAVAILABLE };
