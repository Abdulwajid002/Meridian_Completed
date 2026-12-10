const emailSyncService = require('../services/emailSyncService');

// @desc    Gmail connection status (REQ-10.5)
// @route   GET /api/emails/status
// @access  Private
const getStatus = async (req, res, next) => {
  try {
    const status = await emailSyncService.getStatus(req.user.user_id);
    return res.status(200).json({ success: true, gmail: status });
  } catch (error) {
    next(error);
  }
};

// @desc    Start the OAuth flow (REQ-10.1, REQ-10.2)
// @route   GET /api/emails/oauth/start
// @access  Private
const startOAuth = async (req, res, next) => {
  try {
    const { url } = emailSyncService.getAuthUrl(req.user.user_id);
    // The URL is returned rather than redirected to, so the client controls
    // the navigation. A 302 from an XHR is followed by the browser
    // transparently and the consent page would arrive as an opaque CORS
    // failure instead of a page the user can see.
    return res.status(200).json({ success: true, auth_url: url });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    OAuth callback (REQ-10.2, REQ-10.3)
 * @route   GET /api/emails/oauth/callback
 * @access  PUBLIC — see below
 *
 * This route is deliberately NOT behind `protect`.
 *
 * Google sends the user's browser here as a top-level navigation. There is no
 * Authorization header on it and there cannot be one, so requiring a JWT would
 * make the flow impossible to complete. The signed `state` parameter carries
 * the identity instead, and gmailAuthService.verifyState rejects anything
 * forged, expired or issued for another purpose.
 *
 * It answers with HTML rather than JSON because a person is looking at it.
 */
const oauthCallback = async (req, res) => {
  const { code, state, error: googleError } = req.query;

  const page = (title, message, ok) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #0b1020; color: #e7eaf6; display: grid; place-items: center;
         min-height: 100vh; margin: 0; padding: 24px; }
  .card { max-width: 460px; background: #141a30; border: 1px solid #232b49;
          border-radius: 16px; padding: 28px 30px; text-align: center; }
  .mark { font-size: 34px; line-height: 1; margin-bottom: 14px; }
  h1 { font-size: 19px; margin: 0 0 10px; }
  p { color: #a4adcc; font-size: 14px; line-height: 1.6; margin: 0 0 18px; }
  a { display: inline-block; background: ${ok ? '#4f46e5' : '#334155'}; color: #fff;
      text-decoration: none; padding: 10px 20px; border-radius: 9px;
      font-size: 14px; font-weight: 600; }
</style></head>
<body><div class="card">
  <div class="mark">${ok ? '&#10003;' : '&#9888;'}</div>
  <h1>${title}</h1>
  <p>${message}</p>
  <a href="${(process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '')}/emails">
    Back to Meridian
  </a>
</div></body></html>`;

  // SRS 4.10.2 alternate flow: the user pressed Cancel on the consent screen.
  if (googleError) {
    return res
      .status(200)
      .type('html')
      .send(
        page(
          'Gmail was not connected',
          googleError === 'access_denied'
            ? 'You cancelled the Google consent screen, so no access was granted and nothing was saved.'
            : `Google reported: ${String(googleError).slice(0, 200)}`,
          false
        )
      );
  }

  try {
    const result = await emailSyncService.handleCallback({ code, state });

    let message = 'Gmail is connected. You can sync your job emails from the Emails page.';

    if (result.missingScopes.length > 0) {
      // A user can untick individual permissions on the consent screen.
      // Saying so now beats a 403 when they press Send later.
      const names = result.missingScopes
        .map((s) => s.split('/').pop().replace('gmail.', ''))
        .join(', ');
      message =
        `Gmail is connected, but these permissions were not granted: ${names}. ` +
        'Features that need them will not work until you reconnect and accept all of them.';
    } else if (!result.hasRefreshToken) {
      message =
        'Gmail is connected, but Google did not return a refresh token, so the connection will ' +
        'expire in about an hour. Disconnect and reconnect to get a lasting one.';
    }

    return res
      .status(200)
      .type('html')
      .send(page('Gmail connected', message, result.missingScopes.length === 0));
  } catch (error) {
    return res
      .status(error.statusCode && error.statusCode < 500 ? error.statusCode : 500)
      .type('html')
      .send(page('Gmail was not connected', error.message, false));
  }
};

// @desc    Disconnect Gmail (REQ-10.5)
// @route   DELETE /api/emails/connection
// @access  Private
const disconnect = async (req, res, next) => {
  try {
    const result = await emailSyncService.disconnect(req.user.user_id);
    return res.status(200).json({
      success: true,
      ...result,
      message: result.revokedAtGoogle
        ? 'Gmail disconnected and access revoked at Google.'
        : 'Gmail disconnected. The stored tokens were deleted; Google may still list the app ' +
          'under your account permissions until you remove it there.',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Sync and classify recent job emails (REQ-10.6, REQ-10.7)
// @route   POST /api/emails/sync
// @access  Private
const sync = async (req, res, next) => {
  try {
    const result = await emailSyncService.sync(req.user.user_id, {
      limit: (req.body || {}).limit || null,
      reclassify: Boolean((req.body || {}).reclassify),
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    List synced emails with filters (REQ-10.8)
// @route   GET /api/emails
// @access  Private
const listEmails = async (req, res, next) => {
  try {
    const result = await emailSyncService.list(req.user.user_id, {
      category: req.query.category || null,
      search: req.query.search || null,
      limit: req.query.page_size,
      page: req.query.page,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    One synced email in full
// @route   GET /api/emails/:id
// @access  Private
const getEmail = async (req, res, next) => {
  try {
    const email = await emailSyncService.getOne(req.user.user_id, req.params.id);
    return res.status(200).json({ success: true, email });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete this user's synced inbound mail
// @route   DELETE /api/emails/synced
// @access  Private
const clearSynced = async (req, res, next) => {
  try {
    const result = await emailSyncService.clearSynced(req.user.user_id);
    return res.status(200).json({
      success: true,
      ...result,
      message: `${result.removed} synced email(s) removed from Meridian. Your Gmail is untouched.`,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    AI draft for an email (REQ-11.1, REQ-11.2)
// @route   POST /api/emails/draft
// @access  Private
const draftEmail = async (req, res, next) => {
  try {
    const { preset, job_id, recipient_name, company, notes, reply_to_email_id } = req.body || {};
    const result = await emailSyncService.draft(req.user.user_id, {
      preset: preset || 'follow_up',
      jobId: job_id || null,
      recipientName: recipient_name || null,
      company: company || null,
      notes: notes || null,
      replyToEmailId: reply_to_email_id || null,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Save as a Gmail draft (REQ-11.3)
// @route   POST /api/emails/save-draft
// @access  Private
const saveDraft = async (req, res, next) => {
  try {
    const { to, subject, body } = req.body || {};
    const result = await emailSyncService.saveDraft(req.user.user_id, { to, subject, body });
    return res.status(201).json({ success: true, ...result, message: 'Saved as a Gmail draft.' });
  } catch (error) {
    next(error);
  }
};

// @desc    Send an email, optionally as a reply (REQ-11.3, REQ-11.5, REQ-11.6)
// @route   POST /api/emails/send
// @access  Private
const sendEmail = async (req, res, next) => {
  try {
    const { to, subject, body, reply_to_email_id } = req.body || {};
    const result = await emailSyncService.send(req.user.user_id, {
      to,
      subject,
      body,
      replyToEmailId: reply_to_email_id || null,
    });
    return res.status(200).json({ success: true, ...result, message: 'Email sent.' });
  } catch (error) {
    next(error);
  }
};

// @desc    Build the application kit for preview (REQ-11.4). Sends nothing.
// @route   POST /api/emails/application-kit
// @access  Private
const buildKit = async (req, res, next) => {
  try {
    const { job_id, tone } = req.body || {};
    const kit = await emailSyncService.buildApplicationKit(req.user.user_id, {
      jobId: job_id,
      tone: tone || 'professional',
    });
    // The PDF bytes stay on the server; only the file list goes to the client.
    delete kit._attachments;
    return res.status(200).json({ success: true, ...kit });
  } catch (error) {
    next(error);
  }
};

// @desc    Send the application kit with PDF attachments (REQ-11.4)
// @route   POST /api/emails/application-kit/send
// @access  Private
const sendKit = async (req, res, next) => {
  try {
    const { job_id, to, subject, body, tone } = req.body || {};
    const result = await emailSyncService.sendApplicationKit(req.user.user_id, {
      jobId: job_id,
      to,
      subject,
      body,
      tone: tone || 'professional',
    });
    return res.status(200).json({
      success: true,
      ...result,
      message: `Application sent to ${result.to} with ${result.attachments.length} attachments.`,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getStatus,
  startOAuth,
  oauthCallback,
  disconnect,
  sync,
  listEmails,
  getEmail,
  clearSynced,
  draftEmail,
  saveDraft,
  sendEmail,
  buildKit,
  sendKit,
};
