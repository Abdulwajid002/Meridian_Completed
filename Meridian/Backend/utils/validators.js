/**
 * Input validation helpers.
 *
 * REQ-1.2 requires the system to "check that all required fields are filled and
 * that the email format is valid before saving". The original code checked only
 * for presence — there was no email-format validation anywhere in the backend.
 */

// Deliberately pragmatic rather than RFC-5322 complete: one @, a dot in the
// domain, no spaces, no consecutive dots. Catches real typos without rejecting
// valid institutional addresses like bsse2380273@szabist.pk.
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

const MIN_PASSWORD_LENGTH = 8;

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

const validators = {
  MIN_PASSWORD_LENGTH,

  isValidEmail(email) {
    return typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email.trim());
  },

  /** Returns the normalised email, or throws a 400. */
  requireEmail(email, label = 'email address') {
    if (!email || typeof email !== 'string' || !email.trim()) {
      throw badRequest(`Please enter your ${label}.`);
    }
    if (!validators.isValidEmail(email)) {
      throw badRequest('Please enter a valid email address.');
    }
    return email.trim().toLowerCase();
  },

  /**
   * SRS has no explicit password policy, so this enforces the common baseline:
   * 8 characters with at least one letter and one digit. The original minimum
   * was 6 with no composition rule.
   */
  requirePassword(password, label = 'Password') {
    if (!password || typeof password !== 'string') {
      throw badRequest(`${label} is required.`);
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw badRequest(`${label} must be at least ${MIN_PASSWORD_LENGTH} characters long.`);
    }
    if (password.length > 128) {
      throw badRequest(`${label} must be 128 characters or fewer.`);
    }
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      throw badRequest(`${label} must contain at least one letter and one number.`);
    }
    return password;
  },

  requireFullName(fullName) {
    if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
      throw badRequest('Please enter your full name.');
    }
    const trimmed = fullName.trim();
    if (trimmed.length < 2 || trimmed.length > 150) {
      throw badRequest('Full name must be between 2 and 150 characters.');
    }
    return trimmed;
  },

  /** A 6-digit numeric OTP, as issued. */
  requireOtp(otp) {
    if (!otp || typeof otp !== 'string') {
      throw badRequest('Please enter the 6-digit verification code.');
    }
    const trimmed = otp.trim();
    if (!/^\d{6}$/.test(trimmed)) {
      throw badRequest('The verification code must be 6 digits.');
    }
    return trimmed;
  },

  badRequest,
};

module.exports = validators;
