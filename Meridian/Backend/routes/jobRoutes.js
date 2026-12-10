const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const {
  syncJobs,
  listJobs,
  getJob,
  getSkillDemand,
  cleanupOldJobs,
} = require('../controllers/jobController');

// Every job route requires a valid JWT (SRS 5.3).
router.use(protect);

/**
 * Syncing costs a RapidAPI call, and the free tier is a few hundred a month.
 * Limiting it to 10 an hour per user stops an impatient click-fest from
 * burning the whole month's quota in an afternoon.
 */
const syncLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: 'Too many job syncs. The free API quota is limited — please wait a little before syncing again.',
});

router.post('/sync', syncLimiter, syncJobs);

// These two must be declared BEFORE '/:id', or Express matches "insights" and
// "cleanup" as job ids and the routes become unreachable.
router.get('/insights/skills', getSkillDemand);
router.delete('/cleanup', cleanupOldJobs);

router.get('/', listJobs);
router.get('/:id', getJob);

module.exports = router;
