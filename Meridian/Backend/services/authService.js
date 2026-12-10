const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const userRepository = require('../repositories/userRepository');
const otpRepository = require('../repositories/otpRepository');
const emailService = require('./emailService');
const v = require('../utils/validators');

/**
 * Authentication business logic.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. OTP generation uses crypto.randomInt, not Math.random(). Math.random is
 *    not cryptographically secure and its output is predictable from previous
 *    values — unacceptable for a credential.
 *
 * 2. The verification email is sent BEFORE the OTP row is committed. The old
 *    order wrote the row first and then awaited the send, so a mail failure
 *    left a valid OTP in the database that the user never received. That is
 *    exactly why the broken SMTP looked like "the flow works but no email
 *    arrives".
 *
 * 3. Failed verifications are counted. After OTP_MAX_ATTEMPTS the code is
 *    destroyed. Previously a 6-digit code could be guessed without limit
 *    inside its 10-minute window.
 *
 * 4. Resends are throttled server-side. The 60-second timer in Register.jsx is
 *    client-side only and a direct POST bypasses it.
 *
 * 5. requestForgotPasswordOtp no longer reveals whether an email is registered.
 *    The old 404 "No account found with this email address" let anyone test
 *    which addresses have accounts.
 *
 * 6. Codes are compared with crypto.timingSafeEqual rather than ===.
 *
 * 7. Email format is validated everywhere (REQ-1.2), and the password minimum
 *    is 8 characters with a letter and a digit, up from 6 with no rule.
 */

const OTP_TTL_MINUTES = Number(process.env.OTP_TTL_MINUTES || 10);
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS || 5);
const OTP_RESEND_COOLDOWN_SECONDS = Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 60);
const BCRYPT_ROUNDS = 10;

const generateToken = (userId, email, role) =>
  jwt.sign({ user_id: userId, email, role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

/** Cryptographically secure 6-digit code, uniformly distributed over 100000–999999. */
const generateOtpCode = () => String(crypto.randomInt(100000, 1000000));

/** Constant-time comparison, so response timing cannot leak how much of the code matched. */
function codesMatch(submitted, stored) {
  const a = Buffer.from(String(submitted));
  const b = Buffer.from(String(stored));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function expiryFromNow() {
  return new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Throws a 429 if an OTP for this email+purpose was issued within the cooldown.
 */
async function enforceResendCooldown(email, purpose) {
  const latest = await otpRepository.findLatestForCooldown(email, purpose);
  if (!latest) return;

  const elapsedSeconds = (Date.now() - new Date(latest.created_at).getTime()) / 1000;
  if (elapsedSeconds < OTP_RESEND_COOLDOWN_SECONDS) {
    const wait = Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - elapsedSeconds);
    throw httpError(`Please wait ${wait} more second${wait === 1 ? '' : 's'} before requesting another code.`, 429);
  }
}

/**
 * Validate a submitted OTP, counting failures and destroying the code once the
 * attempt limit is reached. Returns the OTP record on success.
 */
async function consumeOtp(email, submittedOtp, purpose, genericMessage) {
  const record = await otpRepository.findValidOtp(email, purpose);

  // No live code: either never requested, or already expired.
  if (!record) {
    throw httpError(genericMessage, 400);
  }

  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    await otpRepository.deleteOtp(record.otp_id);
    throw httpError('Too many incorrect attempts. Please request a new code.', 429);
  }

  if (!codesMatch(submittedOtp, record.otp_code)) {
    const attempts = await otpRepository.recordFailedAttempt(record.otp_id);
    const remaining = Math.max(0, OTP_MAX_ATTEMPTS - attempts);

    if (remaining === 0) {
      await otpRepository.deleteOtp(record.otp_id);
      throw httpError('Too many incorrect attempts. Please request a new code.', 429);
    }

    throw httpError(
      `Incorrect code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
      400
    );
  }

  return record;
}

/** temp_payload is TEXT holding JSON; tolerate an already-parsed object too. */
function parsePayload(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const authService = {
  /** Log a user in. */
  async loginUser({ email, password }) {
    if (!email || !password) {
      throw httpError('Please provide email and password', 400);
    }

    // Deliberately not run through requireEmail(): a malformed email on login
    // should give the same generic failure as a wrong password, not a hint
    // about which field was wrong.
    const user = await userRepository.findByEmail(email);
    if (!user) {
      throw httpError('Invalid email or password', 401);
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      throw httpError('Invalid email or password', 401);
    }

    const token = generateToken(user.user_id, user.email, user.role);
    delete user.password_hash;

    return { user, token };
  },

  /** Step 1 of signup: issue and email an OTP. No account is created yet. */
  async requestSignupOtp({ full_name, email, password }) {
    const name = v.requireFullName(full_name);
    const normalizedEmail = v.requireEmail(email);
    v.requirePassword(password);

    const existingUser = await userRepository.findByEmail(normalizedEmail);
    if (existingUser) {
      // REQ-1.3 and the SRS 4.1 exception flow both require telling the user
      // their email is already registered, so this is not an enumeration leak
      // we can close — it is specified behaviour for signup.
      throw httpError('An account with this email already exists', 409);
    }

    await enforceResendCooldown(normalizedEmail, 'SIGNUP');

    const otpCode = generateOtpCode();
    const passwordHash = await bcrypt.hash(password, await bcrypt.genSalt(BCRYPT_ROUNDS));

    // Send first. If delivery fails, no OTP row exists, so the user is not left
    // with an unusable pending code and can simply try again.
    await emailService.sendOtpEmail(normalizedEmail, otpCode, 'SIGNUP');

    await otpRepository.createOtp({
      email: normalizedEmail,
      otp_code: otpCode,
      purpose: 'SIGNUP',
      temp_payload: { full_name: name, password_hash: passwordHash },
      expires_at: expiryFromNow(),
    });

    return {
      success: true,
      message: `A 6-digit verification code has been sent to ${normalizedEmail}`,
      expires_in_minutes: OTP_TTL_MINUTES,
    };
  },

  /** Step 2 of signup: verify the OTP and create the account. */
  async verifySignupOtp({ email, otp }) {
    const normalizedEmail = v.requireEmail(email);
    const submittedOtp = v.requireOtp(otp);

    const record = await consumeOtp(
      normalizedEmail,
      submittedOtp,
      'SIGNUP',
      'Invalid or expired verification code'
    );

    const payload = parsePayload(record.temp_payload);
    if (!payload.full_name || !payload.password_hash) {
      await otpRepository.deleteOtp(record.otp_id);
      throw httpError('Signup session corrupted. Please sign up again.', 400);
    }

    // Re-check: someone may have registered this email between step 1 and 2.
    const existingUser = await userRepository.findByEmail(normalizedEmail);
    if (existingUser) {
      await otpRepository.deleteOtp(record.otp_id);
      throw httpError('An account with this email already exists', 409);
    }

    const newUser = await userRepository.createUser({
      full_name: payload.full_name,
      email: normalizedEmail,
      password_hash: payload.password_hash,
      role: 'user',
    });

    await otpRepository.deleteOtp(record.otp_id);

    const token = generateToken(newUser.user_id, newUser.email, newUser.role);
    return { user: newUser, token };
  },

  /**
   * Step 1 of password reset.
   *
   * Always returns the same success response, whether or not the account
   * exists. The old version returned 404 "No account found with this email
   * address", which let anyone enumerate registered users.
   */
  async requestForgotPasswordOtp({ email }) {
    const normalizedEmail = v.requireEmail(email, 'registered email address');

    const genericResponse = {
      success: true,
      message: `If an account exists for ${normalizedEmail}, a password reset code has been sent.`,
      expires_in_minutes: OTP_TTL_MINUTES,
    };

    const user = await userRepository.findByEmail(normalizedEmail);
    if (!user) {
      // Do not send mail, do not create an OTP, do not disclose anything.
      return genericResponse;
    }

    await enforceResendCooldown(normalizedEmail, 'FORGOT_PASSWORD');

    const otpCode = generateOtpCode();
    await emailService.sendOtpEmail(normalizedEmail, otpCode, 'FORGOT_PASSWORD');

    await otpRepository.createOtp({
      email: normalizedEmail,
      otp_code: otpCode,
      purpose: 'FORGOT_PASSWORD',
      temp_payload: { user_id: user.user_id },
      expires_at: expiryFromNow(),
    });

    return genericResponse;
  },

  /** Step 2 of password reset: verify the OTP and set the new password. */
  async verifyForgotPasswordOtp({ email, otp, new_password }) {
    const normalizedEmail = v.requireEmail(email);
    const submittedOtp = v.requireOtp(otp);
    v.requirePassword(new_password, 'New password');

    const record = await consumeOtp(
      normalizedEmail,
      submittedOtp,
      'FORGOT_PASSWORD',
      'Invalid or expired reset code'
    );

    const user = await userRepository.findByEmail(normalizedEmail);
    if (!user) {
      await otpRepository.deleteOtp(record.otp_id);
      throw httpError('Invalid or expired reset code', 400);
    }

    const newPasswordHash = await bcrypt.hash(new_password, await bcrypt.genSalt(BCRYPT_ROUNDS));
    await userRepository.updatePassword(user.user_id, newPasswordHash);
    await otpRepository.deleteOtp(record.otp_id);

    return {
      success: true,
      message: 'Password reset successfully! You can now log in with your new password.',
    };
  },
};

module.exports = authService;
