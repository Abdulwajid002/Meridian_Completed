const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const { ask } = require('../controllers/analyticsController');

/**
 * Junni assistant (SRS 4.14).
 *
 * Every question costs one request from the OpenRouter free allowance, which
 * is account-wide and shared with resume tailoring, email classification and
 * lead extraction. A chat widget invites rapid-fire questions in a way the
 * other features do not, so this is the tightest AI limit in the app: thirty
 * an hour is a real conversation, three hundred is a loop.
 */
router.use(protect);

const chatLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  message:
    'Too many questions in the last hour. Each answer costs an AI request from a daily ' +
    'allowance shared across the whole app.',
});

router.post('/ask', chatLimiter, ask);

module.exports = router;
