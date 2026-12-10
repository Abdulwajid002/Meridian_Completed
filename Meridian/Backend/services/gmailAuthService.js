const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { google } = require('googleapis');
const gmailTokenRepository = require('../repositories/gmailTokenRepository');
const { isConfigured } = require('../utils/tokenCrypto');

/**
 * Google OAuth2 for Gmail (REQ-10.1 to REQ-10.5).
 *
 *
 * WHY THE FLOW IS SERVER-SIDE
 *
 * The browser never receives a Google token. It is sent to Google's consent
 * page, Google redirects back to this backend, and this backend exchanges the
 * code and stores the encrypted tokens. The client only ever learns
 * "connected" or "not connected".
 *
 * That keeps the refresh token — a long-lived credential to someone's entire
 * mailbox — out of localStorage and out of the browser's reach entirely. It
 * also means a future mobile app needs no Google client of its own: it opens
 * the same backend URL and the same flow runs.
 *
 *
 * THE STATE TOKEN IS DOING AUTHENTICATION, NOT JUST CSRF DEFENCE
 *
 * This is the part worth understanding before changing anything here.
 *
 * The callback is a plain browser redirect from Google. It carries no
 * Authorization header, so `protect` cannot run on it and req.user does not
 * exist. The ONLY thing that says which Meridian account this grant belongs
 * to is the `state` parameter we sent to Google and Google echoed back.
 *
 * So state is not a nice-to-have CSRF nonce, it is the identity of the
 * request. If it were guessable or forgeable, an attacker could complete an
 * OAuth flow and have someone else's Gmail tokens written against their own
 * account — or their own tokens written against the victim's account, which
 * would then read the attacker's mail into the victim's Emails page.
 *
 * Hence: signed with JWT_SECRET, carrying the user id, a random nonce, and a
 * purpose claim, and valid for ten minutes. REQ-10.2 asks for exactly this,
 * and the purpose claim additionally stops a normal login JWT from being
 * replayed here as state.
 */

// REQ-10.1. Read, send and compose, which is what SRS 4.10 and 4.11 need:
// readonly to sync and classify, send to send and reply, compose to save a
// Gmail draft. Nothing broader — modify would also allow deleting mail, and
// Meridian never needs to.
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.compose',
];

const STATE_PURPOSE = 'gmail_oauth_state';
const STATE_TTL_SECONDS = 600; // ten minutes: long enough to read a consent screen

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function requireGoogleConfig() {
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI'].filter(
    (k) => !(process.env[k] || '').trim()
  );

  if (missing.length > 0) {
    throw httpError(
      `Gmail is not configured on this server. Missing in Backend/.env: ${missing.join(', ')}. ` +
        'Create an OAuth client at console.cloud.google.com (Web application) and set the redirect ' +
        'URI to match GOOGLE_REDIRECT_URI exactly.',
      503,
      'GMAIL_NOT_CONFIGURED'
    );
  }

  if (!isConfigured()) {
    throw httpError(
      'TOKEN_ENCRYPTION_KEY is not set in Backend/.env, so Gmail tokens cannot be stored securely. ' +
        'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
      503,
      'GMAIL_NOT_CONFIGURED'
    );
  }
}

function newOAuthClient() {
  requireGoogleConfig();
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID.trim(),
    process.env.GOOGLE_CLIENT_SECRET.trim(),
    process.env.GOOGLE_REDIRECT_URI.trim()
  );
}

const gmailAuthService = {
  SCOPES,

  /** Whether the server can do Gmail at all, for the UI to check up front. */
  isConfigured() {
    try {
      requireGoogleConfig();
      return true;
    } catch {
      return false;
    }
  },

  /** REQ-10.1 and REQ-10.2: the consent URL, carrying a signed state token. */
  buildAuthUrl(userId) {
    const client = newOAuthClient();

    const state = jwt.sign(
      { user_id: userId, purpose: STATE_PURPOSE, nonce: crypto.randomBytes(16).toString('hex') },
      process.env.JWT_SECRET,
      { expiresIn: STATE_TTL_SECONDS }
    );

    const url = client.generateAuthUrl({
      // offline is what yields a refresh token at all. Without it the
      // connection dies about an hour later with no way to renew it.
      access_type: 'offline',
      scope: SCOPES,
      state,
      // Google omits the refresh token on a repeat consent for an account that
      // has already granted these scopes. Forcing the prompt means a
      // reconnect always restores a usable refresh token, instead of appearing
      // to succeed and then expiring.
      prompt: 'consent',
      include_granted_scopes: true,
    });

    return { url, state };
  },

  /** REQ-10.2: verify state. Returns the user id it was issued for. */
  verifyState(state) {
    if (!state || typeof state !== 'string') {
      throw httpError('The OAuth state token is missing, so the connection was not completed.', 400, 'BAD_STATE');
    }

    let payload;
    try {
      payload = jwt.verify(state, process.env.JWT_SECRET);
    } catch (err) {
      throw httpError(
        err.name === 'TokenExpiredError'
          ? 'The Gmail connection link expired. Start again from the Emails page.'
          : 'The OAuth state token is invalid, so the connection was refused.',
        400,
        'BAD_STATE'
      );
    }

    // Without this check an ordinary login JWT — which the browser already
    // holds — would be accepted as state.
    if (payload.purpose !== STATE_PURPOSE || !payload.user_id) {
      throw httpError('The OAuth state token is not valid for this flow.', 400, 'BAD_STATE');
    }

    return payload.user_id;
  },

  /**
   * REQ-10.2 and REQ-10.3: exchange the code and store encrypted tokens.
   *
   * State is verified BEFORE the code is exchanged. Exchanging first would
   * mint real tokens for a request we are about to reject, and those tokens
   * would stay live at Google with nothing holding them.
   */
  async handleCallback({ code, state }) {
    const userId = this.verifyState(state);

    if (!code) {
      throw httpError('Google did not return an authorization code, so nothing was saved.', 400);
    }

    const client = newOAuthClient();

    let tokens;
    try {
      ({ tokens } = await client.getToken(code));
    } catch (err) {
      const detail = err.response?.data?.error_description || err.message;
      throw httpError(
        `Google refused the authorization code: ${detail}. ` +
          'The usual cause is GOOGLE_REDIRECT_URI not matching the redirect URI registered in ' +
          'Google Cloud Console character for character.',
        502
      );
    }

    if (!tokens.access_token) {
      throw httpError('Google returned no access token, so nothing was saved.', 502);
    }

    const granted = (tokens.scope || '').split(/\s+/).filter(Boolean);
    const missingScopes = SCOPES.filter((s) => !granted.includes(s));

    await gmailTokenRepository.upsert({
      userId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      scope: tokens.scope || null,
      expiryDate: tokens.expiry_date || null,
    });

    return {
      userId,
      // Google lets a user untick individual permissions on the consent
      // screen. Reported so the UI can say which features will not work,
      // rather than letting Send fail later with a bare 403.
      missingScopes,
      hasRefreshToken: Boolean(tokens.refresh_token),
    };
  },

  /**
   * An OAuth2 client loaded with the user's tokens, refreshing if needed.
   *
   * REQ-10.4 wants a refresh and one retry when Gmail returns 401. Two things
   * cover that: a proactive refresh when the stored expiry has passed, and
   * `gmailService.withRetry`, which catches a 401 that happens anyway — a
   * token can be revoked from the Google account page while the stored expiry
   * still looks fine.
   *
   * Every refreshed access token is written back encrypted, so a long session
   * does not re-refresh on every call.
   */
  async getAuthorizedClient(userId) {
    requireGoogleConfig();

    const stored = await gmailTokenRepository.findByUserId(userId);
    if (!stored) {
      throw httpError('Gmail is not connected. Connect it from the Emails page first.', 409, 'GMAIL_NOT_CONNECTED');
    }

    const client = newOAuthClient();
    client.setCredentials({
      access_token: stored.accessToken,
      refresh_token: stored.refreshToken || undefined,
      expiry_date: stored.tokenExpiry ? new Date(stored.tokenExpiry).getTime() : undefined,
    });

    // Refresh a minute early: a token that expires mid-request is a 401 for
    // no good reason.
    const expiresSoon =
      stored.tokenExpiry && new Date(stored.tokenExpiry).getTime() - Date.now() < 60_000;

    if (expiresSoon) {
      if (!stored.refreshToken) {
        throw httpError(
          'The Gmail access token has expired and there is no refresh token stored. ' +
            'Reconnect Gmail from the Emails page.',
          409,
          'GMAIL_RECONNECT_REQUIRED'
        );
      }
      await this.refreshAccessToken(userId, client);
    }

    return client;
  },

  /** REQ-10.4: refresh and persist. */
  async refreshAccessToken(userId, client) {
    try {
      const { credentials } = await client.refreshAccessToken();
      client.setCredentials(credentials);

      if (credentials.access_token) {
        await gmailTokenRepository.updateAccessToken({
          userId,
          accessToken: credentials.access_token,
          expiryDate: credentials.expiry_date || null,
        });
      }
      return credentials;
    } catch (err) {
      const detail = err.response?.data?.error || err.message;
      // invalid_grant means the grant is gone for good — the user revoked it,
      // changed their password, or it went unused too long. Retrying cannot
      // help, so say "reconnect" rather than "try again".
      throw httpError(
        detail === 'invalid_grant'
          ? 'Google has revoked this Gmail connection. Reconnect it from the Emails page.'
          : `Could not refresh the Gmail token: ${detail}. Reconnect Gmail from the Emails page.`,
        409,
        'GMAIL_RECONNECT_REQUIRED'
      );
    }
  },

  /**
   * REQ-10.5: disconnect.
   *
   * The local row is deleted even if telling Google fails. The user asked to
   * disconnect; leaving an encrypted token behind because a network call
   * failed would be the wrong way to resolve that, and a token we no longer
   * hold cannot be used by us either way.
   */
  async disconnect(userId) {
    const stored = await gmailTokenRepository.findByUserId(userId).catch(() => null);

    let revokedAtGoogle = false;
    if (stored && (stored.refreshToken || stored.accessToken)) {
      try {
        const client = newOAuthClient();
        await client.revokeToken(stored.refreshToken || stored.accessToken);
        revokedAtGoogle = true;
      } catch {
        revokedAtGoogle = false;
      }
    }

    const removed = await gmailTokenRepository.remove(userId);
    return { removed: Boolean(removed), revokedAtGoogle };
  },

  async getStatus(userId) {
    const status = await gmailTokenRepository.getStatus(userId);
    return { ...status, server_configured: this.isConfigured(), scopes: SCOPES };
  },
};

module.exports = gmailAuthService;
