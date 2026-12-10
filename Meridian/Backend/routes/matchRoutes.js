const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const { runMatching, listMatches, listSkillGaps } = require('../controllers/matchController');

router.use(protect);

/**
 * Matching fits a TF-IDF vectorizer over every job description at once, which
 * is CPU-bound on the Python service. 20 runs an hour is generous for a user
 * and stops a held-down button from pinning the machine during a demo.
 */
const matchLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message: 'Too many matching runs. Please wait a moment before running it again.',
});

router.post('/run', matchLimiter, runMatching);

// Before '/' is fine, but keep specific paths above any future '/:id'.
router.get('/gaps', listSkillGaps);
router.get('/', listMatches);

module.exports = router;
