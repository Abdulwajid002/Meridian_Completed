const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const {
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
} = require('../controllers/emailController');

/**
 * Communication Hub routes (SRS 4.10, 4.11).
 *
 * ROUTE ORDER MATTERS HERE
 *
 * '/synced' and every '/oauth/...' path is declared before '/:id'. Express
 * matches in declaration order, so '/:id' placed first would swallow
 * 'GET /api/emails/synced' as an email with the id "synced" — which fails as
 * a confusing 400 about an invalid integer rather than doing what was asked.
 *
 * THE CALLBACK IS PUBLIC AND THAT IS NOT AN OVERSIGHT
 *
 * `protect` is applied per-route rather than with a blanket router.use(),
 * because /oauth/callback must stay reachable without a JWT. Google sends the
 * browser there as a plain navigation with no Authorization header; a signed,
 * ten-minute `state` token carries the identity instead (REQ-10.2), and it is
 * verified before the authorization code is exchanged.
 *
 * Writing it as router.use(protect) with an exception would be easy to get
 * wrong on a later edit, so every route below names its own guard.
 */

// ── Public: the Google redirect lands here ───────────────────────────────
router.get('/oauth/callback', oauthCallback);

// ── Connection (REQ-10.1, 10.2, 10.5) ────────────────────────────────────
router.get('/status', protect, getStatus);
router.get('/oauth/start', protect, startOAuth);
router.delete('/connection', protect, disconnect);

/**
 * Sync and the AI routes are rate limited for the same reason as Module 6's
 * generation: the OpenRouter allowance is account-wide, not per user, so one
 * person holding down Sync can exhaust the whole deployment's daily quota.
 *
 * Sync gets a slightly higher cap than drafting because a sync that finds no
 * new mail costs no model request at all — already-stored messages are
 * skipped before classification.
 */
const syncLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message:
    'Too many syncs in the last hour. Each sync that finds new mail costs one AI request from a ' +
    'daily allowance shared across the whole app, so syncing is capped — please wait before retrying.',
});

const draftLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  message:
    'Too many drafts in the last hour. AI drafting draws on a daily allowance shared across the ' +
    'whole app, so it is capped — please wait before trying again.',
});

/**
 * The application kit is capped hardest of all: one send costs FOUR model
 * requests (a cover letter and a tailored resume for the preview, then both
 * again at send time, because the server regenerates rather than trusting
 * attachments posted back by the client). On the un-funded free tier that is
 * 8% of a day's allowance per application.
 */
const kitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 6,
  message:
    'Too many application kits in the last hour. Each one costs several AI requests from a shared ' +
    'daily allowance, so it is capped — please wait before building another.',
});

// ── Sync and classify (REQ-10.6, 10.7) ───────────────────────────────────
router.post('/sync', protect, syncLimiter, sync);

// ── Drafting and sending (REQ-11.1 to REQ-11.6) ──────────────────────────
router.post('/draft', protect, draftLimiter, draftEmail);
router.post('/save-draft', protect, saveDraft);
router.post('/send', protect, sendEmail);
router.post('/application-kit', protect, kitLimiter, buildKit);
router.post('/application-kit/send', protect, kitLimiter, sendKit);

// ── Listing (REQ-10.8). '/synced' before '/:id'. ─────────────────────────
router.delete('/synced', protect, clearSynced);
router.get('/', protect, listEmails);
router.get('/:id', protect, getEmail);

module.exports = router;
