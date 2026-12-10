const db = require('../config/db');

/**
 * Data Access Layer (DAL) for the email_otps table.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. createOtp() now runs its DELETE and INSERT in one transaction. Previously
 *    they were two independent statements, so a crash between them could wipe a
 *    user's pending OTP without issuing a replacement.
 *
 * 2. findValidOtp() no longer takes the submitted code. It looks up the newest
 *    live OTP for an email+purpose, and the service compares codes and counts
 *    failures. The old version silently returned null for both "wrong code" and
 *    "expired code", which made an attempt counter impossible — you cannot
 *    count failures against a row you never found.
 *
 * 3. recordFailedAttempt() / findLatestForCooldown() back the brute-force lock
 *    and the server-side resend cooldown. A 6-digit code with a 10-minute
 *    window and unlimited guesses falls in minutes.
 */

const otpRepository = {
  /**
   * Save a newly generated OTP, replacing any pending one for the same
   * email + purpose.
   */
  async createOtp({ email, otp_code, purpose, temp_payload, expires_at }) {
    const normalizedEmail = email.trim().toLowerCase();
    const client = await db.pool.connect();

    try {
      await client.query('BEGIN');

      await client.query(
        'DELETE FROM email_otps WHERE LOWER(email) = $1 AND purpose = $2',
        [normalizedEmail, purpose]
      );

      const result = await client.query(
        `INSERT INTO email_otps (email, otp_code, purpose, temp_payload, expires_at, attempts)
         VALUES ($1, $2, $3, $4, $5, 0)
         RETURNING otp_id, email, otp_code, purpose, expires_at, created_at`,
        [
          normalizedEmail,
          otp_code,
          purpose,
          temp_payload ? JSON.stringify(temp_payload) : null,
          expires_at,
        ]
      );

      await client.query('COMMIT');
      return result.rows[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Fetch the newest non-expired OTP record for this email + purpose,
   * regardless of whether the user's submitted code matches. The service
   * does the comparison so a mismatch can be counted.
   */
  async findValidOtp(email, purpose) {
    const result = await db.query(
      `SELECT otp_id, email, otp_code, purpose, temp_payload, attempts,
              expires_at, created_at
         FROM email_otps
        WHERE LOWER(email) = $1
          AND purpose = $2
          AND expires_at > NOW()
        ORDER BY created_at DESC
        LIMIT 1`,
      [email.trim().toLowerCase(), purpose]
    );
    return result.rows[0] || null;
  },

  /**
   * Increment the failure counter and return the new total, so the service can
   * decide whether the code is now locked.
   */
  async recordFailedAttempt(otpId) {
    const result = await db.query(
      `UPDATE email_otps
          SET attempts = attempts + 1
        WHERE otp_id = $1
        RETURNING attempts`,
      [otpId]
    );
    return result.rows[0] ? result.rows[0].attempts : 0;
  },

  /**
   * Most recent OTP for this email + purpose, expired or not. Used to enforce
   * the resend cooldown server-side — the 60-second timer in Register.jsx is
   * client-side only and a direct API call bypasses it entirely.
   */
  async findLatestForCooldown(email, purpose) {
    const result = await db.query(
      `SELECT otp_id, created_at
         FROM email_otps
        WHERE LOWER(email) = $1
          AND purpose = $2
        ORDER BY created_at DESC
        LIMIT 1`,
      [email.trim().toLowerCase(), purpose]
    );
    return result.rows[0] || null;
  },

  /** Delete a single OTP once it has been used. */
  async deleteOtp(otpId) {
    await db.query('DELETE FROM email_otps WHERE otp_id = $1', [otpId]);
  },

  /** Housekeeping: clear expired rows. Safe to call on a schedule. */
  async deleteExpired() {
    const result = await db.query('DELETE FROM email_otps WHERE expires_at < NOW()');
    return result.rowCount;
  },
};

module.exports = otpRepository;
