const proposalService = require('../services/proposalService');

// @desc    Generate a cover letter or freelance proposal (REQ-7.1)
// @route   POST /api/proposals/generate
// @access  Private
const generateContent = async (req, res, next) => {
  try {
    const { job_id, content_type, tone } = req.body || {};

    const result = await proposalService.generateContent(req.user.user_id, {
      jobId: job_id,
      contentType: content_type || 'cover_letter',
      tone: tone || 'professional',
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Tailor the active resume for a matched job (REQ-8.1)
// @route   POST /api/proposals/tailor-resume
// @access  Private
const tailorResume = async (req, res, next) => {
  try {
    const result = await proposalService.tailorResume(req.user.user_id, {
      jobId: (req.body || {}).job_id,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    OpenRouter configuration and remaining free-tier allowance
// @route   GET /api/proposals/llm-status
// @access  Private
const llmStatus = async (req, res, next) => {
  try {
    const status = await proposalService.getLlmStatus();
    return res.status(200).json({ success: true, llm: status });
  } catch (error) {
    next(error);
  }
};

// @desc    Save a generated item (REQ-7.4, REQ-9.1)
// @route   POST /api/proposals
// @access  Private
const saveProposal = async (req, res, next) => {
  try {
    const { job_id, proposal_type, proposal_text, model_used, is_mock } = req.body || {};

    const saved = await proposalService.save(req.user.user_id, {
      jobId: job_id,
      proposalType: proposal_type,
      proposalText: proposal_text,
      modelUsed: model_used,
      isMock: is_mock,
    });

    return res.status(201).json({ success: true, proposal: saved });
  } catch (error) {
    next(error);
  }
};

// @desc    List saved items with search and filters (REQ-9.4)
// @route   GET /api/proposals
// @access  Private
const listProposals = async (req, res, next) => {
  try {
    const result = await proposalService.list(req.user.user_id, {
      type: req.query.type || null,
      status: req.query.status || null,
      search: req.query.search || null,
      limit: req.query.page_size,
      page: req.query.page,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Full text of one saved item
// @route   GET /api/proposals/:id
// @access  Private
const getProposal = async (req, res, next) => {
  try {
    const item = await proposalService.getOne(req.user.user_id, req.params.id);
    return res.status(200).json({ success: true, proposal: item });
  } catch (error) {
    next(error);
  }
};

// @desc    Update the text of a saved item (REQ-7.5)
// @route   PATCH /api/proposals/:id/text
// @access  Private
const updateProposalText = async (req, res, next) => {
  try {
    const updated = await proposalService.updateText(
      req.user.user_id,
      req.params.id,
      (req.body || {}).proposal_text
    );
    return res.status(200).json({ success: true, proposal: updated });
  } catch (error) {
    next(error);
  }
};

// @desc    Move a saved item through the lifecycle (REQ-9.2, REQ-9.3)
// @route   PATCH /api/proposals/:id/status
// @access  Private
const updateProposalStatus = async (req, res, next) => {
  try {
    const updated = await proposalService.updateStatus(
      req.user.user_id,
      req.params.id,
      (req.body || {}).status
    );
    return res.status(200).json({ success: true, proposal: updated });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete a saved item (REQ-9.5)
// @route   DELETE /api/proposals/:id
// @access  Private
const deleteProposal = async (req, res, next) => {
  try {
    await proposalService.remove(req.user.user_id, req.params.id);
    return res.status(200).json({ success: true, message: 'Saved item deleted.' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  generateContent,
  tailorResume,
  llmStatus,
  saveProposal,
  listProposals,
  getProposal,
  updateProposalText,
  updateProposalStatus,
  deleteProposal,
};
