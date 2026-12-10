const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { overview } = require('../controllers/analyticsController');

/** Analytics (SRS 4.16). Read-only, no AI, no rate limit beyond the general one. */
router.use(protect);
router.get('/', overview);

module.exports = router;
