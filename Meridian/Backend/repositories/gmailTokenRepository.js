const db = require('../config/db');
const { encrypt, decrypt } = require('../utils/tokenCrypto');

/**
 * Gmail OAuth tokens (REQ-10.3, REQ-10.5).
 *
 * Plaintext tokens exist only as function arguments and return values here.
 * Everything that reaches SQL is ciphertext, and every read decrypts, so no
 * caller above this layer ever has to remember to encrypt. That is the point
 * of putting it in the repository rather than the service: forgetting is not
 * an option a caller has.
 *
 * One row per user (user_id is the primary key), because a user connects one
 * Gmail account.
 */

const gmailTokenRepository = {
  /**
   * Store or replace a user's tokens.
   *
   * Google omits the refresh token on re-consent unless prompt=consent forced
   * a fresh grant. Passing refreshToken = null must therefore KEEP the stored
   * one rather than wipe it — losing it means the connection silently dies at
   * the next access-token expiry, about an hour later, which is a miserable
   * bug to track down. Hence COALESCE on the three refresh columns.
   */
  async upsert({ userId, accessToken, refreshToken, scope, expiryDate }) {
    const access = encrypt(accessToken);
    const refresh = refreshToken ? encrypt(refreshToken) : null;

    const { rows } = await db.query(
      `INSERT INTO gmail_tokens
          (user_id, access_token_enc, token_iv, token_auth_tag,
           refresh_token_enc, refresh_token_iv, refresh_token_auth_tag,
           scope, token_expiry, connected_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
       ON CONFLICT (user_id) DO UPDATE SET
          access_token_enc       = EXCLUDED.access_token_enc,
          token_iv               = EXCLUDED.token_iv,
          token_auth_tag         = EXCLUDED.token_auth_tag,
          refresh_token_enc      = COALESCE(EXCLUDED.refresh_token_enc, gmail_tokens.refresh_token_enc),
          refresh_token_iv       = COALESCE(EXCLUDED.refresh_token_iv, gmail_tokens.refresh_token_iv),
          refresh_token_auth_tag = COALESCE(EXCLUDED.refresh_token_auth_tag, gmail_tokens.refresh_token_auth_tag),
          scope                  = COALESCE(EXCLUDED.scope, gmail_tokens.scope),
          token_expiry           = EXCLUDED.token_expiry,
          updated_at             = NOW()
       RETURNING user_id, scope, token_expiry, connected_at, updated_at`,
      [
        userId,
        access.ciphertext,
        access.iv,
        access.authTag,
        refresh ? refresh.ciphertext : null,
        refresh ? refresh.iv : null,
        refresh ? refresh.authTag : null,
        scope || null,
        expiryDate ? new Date(expiryDate) : null,
      ]
    );
    return rows[0];
  },

  /**
   * Decrypted tokens for a user, or null if Gmail is not connected.
   *
   * A refresh token that fails to decrypt is reported as absent rather than
   * thrown: the access token may still be valid, so the sensible outcome is a
   * working session now and a reconnect prompt when it expires — not a hard
   * failure on a feature that would have worked.
   */
  async findByUserId(userId) {
    const { rows } = await db.query(
      `SELECT user_id, access_token_enc, token_iv, token_auth_tag,
              refresh_token_enc, refresh_token_iv, refresh_token_auth_tag,
              scope, token_expiry, connected_at, updated_at
         FROM gmail_tokens WHERE user_id = $1`,
      [userId]
    );
    const row = rows[0];
    if (!row) return null;

    const accessToken = decrypt({
      ciphertext: row.access_token_enc,
      iv: row.token_iv,
      authTag: row.token_auth_tag,
    });

    let refreshToken = null;
    if (row.refresh_token_enc && row.refresh_token_iv && row.refresh_token_auth_tag) {
      try {
        refreshToken = decrypt({
          ciphertext: row.refresh_token_enc,
          iv: row.refresh_token_iv,
          authTag: row.refresh_token_auth_tag,
        });
      } catch {
        refreshToken = null;
      }
    }

    return {
      userId: row.user_id,
      accessToken,
      refreshToken,
      scope: row.scope,
      tokenExpiry: row.token_expiry,
      connectedAt: row.connected_at,
      updatedAt: row.updated_at,
    };
  },

  /**
   * Connection status WITHOUT decrypting anything (REQ-10.5).
   *
   * The Emails page asks this on every load. Decryption is unnecessary work
   * for a yes/no answer, and a token that cannot be decrypted — a changed key,
   * say — should still report "connected, needs reconnecting" rather than
   * crash the page it sits on.
   */
  async getStatus(userId) {
    const { rows } = await db.query(
      `SELECT scope, token_expiry, connected_at, updated_at,
              (refresh_token_enc IS NOT NULL) AS has_refresh_token
         FROM gmail_tokens WHERE user_id = $1`,
      [userId]
    );
    const row = rows[0];
    if (!row) return { connected: false };

    return {
      connected: true,
      scope: row.scope,
      token_expiry: row.token_expiry,
      connected_at: row.connected_at,
      updated_at: row.updated_at,
      has_refresh_token: row.has_refresh_token,
      // Expiry alone does not mean broken: a refresh token fixes it silently.
      access_token_expired: row.token_expiry ? new Date(row.token_expiry) <= new Date() : null,
    };
  },

  /** Update just the access token after a refresh (REQ-10.4). */
  async updateAccessToken({ userId, accessToken, expiryDate }) {
    const access = encrypt(accessToken);
    const { rows } = await db.query(
      `UPDATE gmail_tokens
          SET access_token_enc = $1, token_iv = $2, token_auth_tag = $3,
              token_expiry = $4, updated_at = NOW()
        WHERE user_id = $5
        RETURNING user_id, token_expiry`,
      [access.ciphertext, access.iv, access.authTag, expiryDate ? new Date(expiryDate) : null, userId]
    );
    return rows[0] || null;
  },

  /** REQ-10.5: revoke the connection locally. */
  async remove(userId) {
    const { rows } = await db.query(
      'DELETE FROM gmail_tokens WHERE user_id = $1 RETURNING user_id',
      [userId]
    );
    return rows[0] || null;
  },
};

module.exports = gmailTokenRepository;
