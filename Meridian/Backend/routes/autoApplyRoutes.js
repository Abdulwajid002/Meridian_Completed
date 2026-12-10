const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const {
  scan,
  fill,
  status,
  close,
  check,
  blockedDomains,
} = require('../controllers/autoApplyController');

/**
 * Auto-Apply routes (SRS 4.13).
 *
 * Both scanning and filling start a real Chrome process, which costs hundreds
 * of megabytes of memory and several seconds. A loop of either would leave
 * orphaned browsers behind and could take the machine down, so both are
 * capped well below anything a person doing this by hand would reach.
 */

router.use(protect);

const scanLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many form scans. Each one opens a browser — wait a few minutes.',
});

const fillLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many fill attempts. Finish the form that is open, then try again.',
});

// ── Pre-flight: no browser involved (REQ-13.2) ───────────────────────────
router.get('/blocked-domains', blockedDomains);
router.post('/check', check);

// ── Scan and fill ────────────────────────────────────────────────────────
router.post('/scan', scanLimiter, scan);
router.post('/fill', fillLimiter, fill);

// ── The open window (REQ-13.6) ───────────────────────────────────────────
router.get('/status', status);
router.delete('/session', close);

module.exports = router;
