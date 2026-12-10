const express = require('express');
const router = express.Router();
const {
  loginUser,
  requestSignupOtp,
  verifySignupOtp,
  requestForgotPasswordOtp,
  verifyForgotPasswordOtp,
} = require('../controllers/authController');
const {
  loginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
} = require('../middleware/rateLimitMiddleware');

// Standard Login
router.post('/login', loginLimiter, loginUser);

// Signup with Email OTP Verification
// Request routes are limited harder than verify routes because each request
// sends a real email through the configured sender.
router.post('/signup-otp', otpRequestLimiter, requestSignupOtp);
router.post('/verify-signup-otp', otpVerifyLimiter, verifySignupOtp);

// Forgot Password with Email OTP Verification
router.post('/forgot-password-otp', otpRequestLimiter, requestForgotPasswordOtp);
router.post('/verify-forgot-password-otp', otpVerifyLimiter, verifyForgotPasswordOtp);

module.exports = router;
