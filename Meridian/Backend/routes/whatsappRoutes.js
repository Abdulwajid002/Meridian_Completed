const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const {
  connect,
  status,
  disconnect,
  listChats,
  setMonitored,
  listLeads,
  getLead,
  matchLead,
  retryPending,
  ingestTest,
} = require('../controllers/whatsappController');

/**
 * WhatsApp job lead routes (SRS 4.12).
 *
 * ROUTE ORDER: '/leads/retry' is declared before '/leads/:id', or Express
 * would match it as a lead with the id "retry" and fail with a confusing
 * "must be a positive integer".
 */

router.use(protect);

/**
 * Starting a session launches a real Chrome process. Two users pressing
 * Connect at once would fight over one shared session (SRS 3.5), and a loop of
 * connect attempts would leave orphaned browsers behind, so it is capped
 * tightly. The service itself also refuses to start a second session while one
 * is starting.
 */
const connectLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  message: 'Too many connection attempts. Wait a few minutes before trying again.',
});

/**
 * Manual ingestion costs one AI request per message, from the same
 * account-wide daily allowance as everything else.
 */
const ingestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message:
    'Too many test messages in the last hour. Each one costs an AI request from a daily allowance ' +
    'shared across the whole app.',
});

// ── Session (REQ-12.1, 12.2, 12.8) ───────────────────────────────────────
router.get('/status', status);
router.post('/connect', connectLimiter, connect);
router.delete('/session', disconnect);

// ── Chats (REQ-12.3) ─────────────────────────────────────────────────────
router.get('/chats', listChats);
router.put('/chats/monitored', setMonitored);

// ── Leads (REQ-12.5, 12.6). '/leads/retry' before '/leads/:id'. ──────────
router.post('/leads/retry', ingestLimiter, retryPending);
router.get('/leads', listLeads);
router.get('/leads/:id', getLead);
router.post('/leads/:id/match', matchLead);

// ── Development and demo ─────────────────────────────────────────────────
router.post('/ingest-test', ingestLimiter, ingestTest);

module.exports = router;
