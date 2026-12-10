const whatsappSessionService = require('../services/whatsappSessionService');
const leadIngestService = require('../services/leadIngestService');
const matchService = require('../services/matchService');

// @desc    Start a WhatsApp Web session and produce a QR code (REQ-12.1)
// @route   POST /api/whatsapp/connect
// @access  Private
const connect = async (req, res, next) => {
  try {
    const result = await whatsappSessionService.connect();
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Session status, QR code and counters (REQ-12.2)
// @route   GET /api/whatsapp/status
// @access  Private
const status = async (req, res, next) => {
  try {
    return res.status(200).json({ success: true, whatsapp: whatsappSessionService.getStatus() });
  } catch (error) {
    next(error);
  }
};

// @desc    Close the session and require a new QR scan (REQ-12.2, REQ-12.8)
// @route   DELETE /api/whatsapp/session
// @access  Private
const disconnect = async (req, res, next) => {
  try {
    const result = await whatsappSessionService.disconnect();
    return res.status(200).json({
      success: true,
      ...result,
      message: 'WhatsApp disconnected and the stored session removed. Connecting again needs a new QR scan.',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    List visible groups and channels (REQ-12.3)
// @route   GET /api/whatsapp/chats
// @access  Private
const listChats = async (req, res, next) => {
  try {
    const chats = await whatsappSessionService.listChats();
    return res.status(200).json({ success: true, chats, count: chats.length });
  } catch (error) {
    next(error);
  }
};

// @desc    Choose which chats are watched (REQ-12.3)
// @route   PUT /api/whatsapp/chats/monitored
// @access  Private
const setMonitored = async (req, res, next) => {
  try {
    const result = whatsappSessionService.setMonitoredChats((req.body || {}).monitored_chats || []);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    List extracted leads ranked by match quality (REQ-12.6)
// @route   GET /api/whatsapp/leads
// @access  Private
const listLeads = async (req, res, next) => {
  try {
    const result = await leadIngestService.list(req.user.user_id, {
      limit: req.query.page_size,
      page: req.query.page,
      minScore: req.query.min_score !== undefined ? req.query.min_score : null,
      search: req.query.search || null,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    One lead in full, including the original message
// @route   GET /api/whatsapp/leads/:id
// @access  Private
const getLead = async (req, res, next) => {
  try {
    const lead = await leadIngestService.getOne(req.params.id);
    return res.status(200).json({ success: true, lead });
  } catch (error) {
    next(error);
  }
};

// @desc    Match one lead against the active resume (REQ-12.6)
// @route   POST /api/whatsapp/leads/:id/match
// @access  Private
const matchLead = async (req, res, next) => {
  try {
    const lead = await leadIngestService.getOne(req.params.id);

    if (!lead.job_id) {
      // A lead with no promoted job row cannot be scored. That happens when
      // promotion failed, so the honest answer names the cause rather than
      // reporting a generic failure.
      return res.status(409).json({
        success: false,
        message:
          'This lead has no job record to match against, so it cannot be scored. ' +
          'It was saved as a lead, but promoting it to a job failed — check the backend log.',
      });
    }

    // Reuses Module 5 unchanged, which is the whole reason leads are promoted
    // into `jobs` in the first place.
    const result = await matchService.runMatching(req.user.user_id, { jobIds: [lead.job_id] });
    return res.status(200).json({ success: true, lead_id: lead.id, job_id: lead.job_id, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Retry messages left unextracted by an AI outage
// @route   POST /api/whatsapp/leads/retry
// @access  Private
const retryPending = async (req, res, next) => {
  try {
    const result = await leadIngestService.retryPending({ limit: (req.body || {}).limit || 10 });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Feed a message into the pipeline by hand (development and demo)
 * @route   POST /api/whatsapp/ingest-test
 * @access  Private
 *
 * Exists for two honest reasons. A viva demo cannot wait for a real job post
 * to arrive in a group, and the pipeline has to be demonstrable without
 * handing over a phone. It writes to the same tables through the same code
 * path as a real message, so what it demonstrates is real — only the transport
 * is skipped.
 *
 * Leads created this way carry their own channel id so they are
 * distinguishable from genuine ones, the same labelling rule applied to sample
 * jobs and mock AI output.
 */
const ingestTest = async (req, res, next) => {
  try {
    const { text, channel_name } = req.body || {};

    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ success: false, message: 'Provide a message in "text".' });
    }

    const result = await leadIngestService.ingestMessage({
      text,
      sourceChannel: 'manual@test',
      sourceChannelName: channel_name || 'Manually entered (test)',
      receivedAt: new Date(),
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

module.exports = {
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
};
