const userService = require('../services/userService');

// @desc    Get user profile with active resume overview
// @route   GET /api/users/profile
// @access  Private
const getUserProfile = async (req, res, next) => {
  try {
    const user = await userService.getUserProfile(req.user.user_id);
    return res.status(200).json({ success: true, user });
  } catch (error) {
    next(error);
  }
};

// @desc    Update user profile fields
// @route   PUT /api/users/profile
// @access  Private
const updateUserProfile = async (req, res, next) => {
  try {
    const { full_name, phone, linkedin_url, github_url, portfolio_url, location } = req.body;

    const updatedUser = await userService.updateUserProfile(req.user.user_id, {
      full_name,
      phone,
      linkedin_url,
      github_url,
      portfolio_url,
      location,
    });

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      user: updatedUser,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Real counts for the dashboard
// @route   GET /api/users/dashboard
// @access  Private
//
// Added so Dashboard.jsx can show measured numbers. It previously made no API
// calls and displayed hardcoded KPIs.
const getDashboardStats = async (req, res, next) => {
  try {
    const stats = await userService.getDashboardStats(req.user.user_id);
    return res.status(200).json({ success: true, stats });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getUserProfile,
  updateUserProfile,
  getDashboardStats,
};
