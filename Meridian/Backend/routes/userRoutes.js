const express = require('express');
const router = express.Router();
const {
  getUserProfile,
  updateUserProfile,
  getDashboardStats,
} = require('../controllers/userController');
const { protect } = require('../middleware/authMiddleware');

// Every user route requires a valid JWT (SRS 5.3).
router.use(protect);

router.get('/profile', getUserProfile);
router.put('/profile', updateUserProfile);

// Feeds the dashboard with real counts instead of hardcoded ones.
router.get('/dashboard', getDashboardStats);

module.exports = router;
