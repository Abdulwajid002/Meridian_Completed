const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { rateLimit } = require('../middleware/rateLimitMiddleware');
const {
  generateContent,
  tailorResume,
  llmStatus,
  saveProposal,
  listProposals,
  getProposal,
  updateProposalText,
  updateProposalStatus,
  deleteProposal,
} = require('../controllers/proposalController');

router.use(protect);

/**
 * Generation is rate limited harder than anything else in the app, for a
 * reason that is easy to miss:
 *
 * The OpenRouter allowance is an ACCOUNT-level counter, not a per-user one.
 * On the free tier that is 20 requests/minute and 50 requests/day across the
 * whole deployment (1,000/day once $10 of credits has ever been purchased),
 * shared by every model whose id ends in ":free". So every user of this
 * install draws from the same bucket, and one person holding down Generate
 * can exhaust the day's quota for everybody — including for the supervisor
 * demo an hour later.
 *
 * A per-user limiter cannot fully protect a shared resource, so this is a
 * cap on the obvious abuse rather than a quota system. 15/hour per account
 * keeps one user from draining 50 daily requests on their own while staying
 * well clear of anything a real person would hit: generating 15 drafts in an
 * hour already means something has gone wrong.
 *
 * The honest fix for a real deployment is a server-side counter against the
 * account's remaining allowance, which /api/proposals/llm-status exposes.
 * Recorded as a limitation rather than pretended away.
 */
const generateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  message:
    'Too many generations in the last hour. The OpenRouter free tier allows a limited number ' +
    'of requests per day across the whole app, so generation is capped — please wait before trying again.',
});

// Specific paths first: '/llm-status' and the two generate routes must be
// declared above '/:id', or Express would match them as an id.
router.get('/llm-status', llmStatus);
router.post('/generate', generateLimiter, generateContent);
router.post('/tailor-resume', generateLimiter, tailorResume);

router.get('/', listProposals);
router.post('/', saveProposal);

router.get('/:id', getProposal);
router.patch('/:id/text', updateProposalText);
router.patch('/:id/status', updateProposalStatus);
router.delete('/:id', deleteProposal);

module.exports = router;
