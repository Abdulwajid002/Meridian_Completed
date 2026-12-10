const autoApplyService = require('../services/autoApplyService');
const autoApplyPolicy = require('../services/autoApplyPolicy');

// @desc    Scan a job's application form and map the user's data to it
// @route   POST /api/auto-apply/scan
// @access  Private
// @req     REQ-13.1, REQ-13.2, REQ-13.3, REQ-13.4
const scan = async (req, res, next) => {
  try {
    const { jobId, proposalId } = req.body || {};
    const result = await autoApplyService.scan(req.user.user_id, { jobId, proposalId });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Fill the mapped fields in a visible browser. Never submits.
// @route   POST /api/auto-apply/fill
// @access  Private
// @req     REQ-13.5, REQ-13.6, REQ-13.7
const fill = async (req, res, next) => {
  try {
    const { scanId, overrides } = req.body || {};
    if (!scanId || typeof scanId !== 'string') {
      return res.status(400).json({ success: false, message: 'scanId is required.' });
    }
    const result = await autoApplyService.fill(req.user.user_id, {
      scanId,
      overrides: overrides && typeof overrides === 'object' ? overrides : {},
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Whether a form window is still open, and for how long
// @route   GET /api/auto-apply/status
// @access  Private
const status = async (req, res, next) => {
  try {
    const result = await autoApplyService.status(req.user.user_id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Close the open form window early
// @route   DELETE /api/auto-apply/session
// @access  Private
const close = async (req, res, next) => {
  try {
    const result = await autoApplyService.close(req.user.user_id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Whether a URL may be scanned at all, without launching anything
// @route   POST /api/auto-apply/check
// @access  Private
// @req     REQ-13.2 — lets the Jobs page disable the button instead of
//          failing after the user clicks it.
const check = async (req, res, next) => {
  try {
    const { url } = req.body || {};
    const verdict = autoApplyPolicy.checkUrl(url);
    return res.status(200).json({ success: true, ...verdict });
  } catch (error) {
    next(error);
  }
};

// @desc    The blocked-domain list, so the UI can explain the refusal
// @route   GET /api/auto-apply/blocked-domains
// @access  Private
const blockedDomains = async (req, res, next) => {
  try {
    return res.status(200).json({ success: true, domains: autoApplyPolicy.BLOCKED_DOMAINS });
  } catch (error) {
    next(error);
  }
};

module.exports = { scan, fill, status, close, check, blockedDomains };
