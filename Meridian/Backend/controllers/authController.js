const authService = require('../services/authService');

/**
 * Thin HTTP layer. All business logic lives in authService.
 *
 * The old controllers each called res.status(error.statusCode) before
 * next(error), because the previous errorMiddleware inferred the status from
 * res.statusCode. errorMiddleware now reads err.statusCode directly, so that
 * dance is gone and these are plain pass-throughs.
 */

// @desc    Authenticate user & get token
// @route   POST /api/auth/login
// @access  Public
const loginUser = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const result = await authService.loginUser({ email, password });

    return res.status(200).json({
      success: true,
      message: 'Login successful',
      token: result.token,
      user: result.user,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Step 1: Request Signup OTP
// @route   POST /api/auth/signup-otp
// @access  Public
const requestSignupOtp = async (req, res, next) => {
  try {
    const { full_name, email, password } = req.body;
    const result = await authService.requestSignupOtp({ full_name, email, password });
    return res.status(200).json(result);
  } catch (error) {
    next(error);
  }
};

// @desc    Step 2: Verify Signup OTP & Create Account
// @route   POST /api/auth/verify-signup-otp
// @access  Public
const verifySignupOtp = async (req, res, next) => {
  try {
    const { email, otp } = req.body;
    const result = await authService.verifySignupOtp({ email, otp });

    return res.status(201).json({
      success: true,
      message: 'Account verified and created successfully',
      token: result.token,
      user: result.user,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Step 1: Request Forgot Password OTP
// @route   POST /api/auth/forgot-password-otp
// @access  Public
const requestForgotPasswordOtp = async (req, res, next) => {
  try {
    const { email } = req.body;
    const result = await authService.requestForgotPasswordOtp({ email });
    return res.status(200).json(result);
  } catch (error) {
    next(error);
  }
};

// @desc    Step 2: Verify OTP & Reset Password
// @route   POST /api/auth/verify-forgot-password-otp
// @access  Public
const verifyForgotPasswordOtp = async (req, res, next) => {
  try {
    const { email, otp, new_password } = req.body;
    const result = await authService.verifyForgotPasswordOtp({ email, otp, new_password });
    return res.status(200).json(result);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  loginUser,
  requestSignupOtp,
  verifySignupOtp,
  requestForgotPasswordOtp,
  verifyForgotPasswordOtp,
};
