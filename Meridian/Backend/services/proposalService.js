const axios = require('axios');
const proposalRepository = require('../repositories/proposalRepository');
const resumeRepository = require('../repositories/resumeRepository');
const notificationService = require('./notificationService');

/**
 * Application Studio orchestration (SRS 4.7, 4.8, 4.9).
 *
 * Division of labour, following SRS 4.7.2 step 2 — "The AI Service builds a
 * prompt from the resume, job, and match data and calls the LLM through
 * OpenRouter":
 *
 *   Python AI service : prompt construction, the OpenRouter call, the model
 *                       fallback chain, structural validation of JSON output.
 *   This layer        : who is allowed to generate what, translating the AI
 *                       service's failures into messages a user can act on,
 *                       and persistence of saved items.
 *
 * So there is no OpenRouter key in Backend/.env and no HTTP call to
 * openrouter.ai anywhere in the Node tree. One service owns the model, which
 * is what REQ-7.3's "one function" means in practice.
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';

// Generation is slower than matching: a 1,200-token completion on a free model
// during peak hours can genuinely take a minute, and a free model that is
// queueing can take longer. The gateway has its own per-model timeout
// (LLM_TIMEOUT_SECONDS, 90s default) and may try several models, so this
// ceiling has to clear the worst realistic case of chain * per-model timeout,
// or Node would abandon a request the AI service is still working on.
const GENERATE_TIMEOUT_MS = Number(process.env.GENERATE_TIMEOUT_MS || 300000);

const CONTENT_TYPES = ['cover_letter', 'proposal'];

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Translate an AI-service failure into a user-facing error (REQ-7.6).
 *
 * The status codes are chosen by the Python layer and passed through rather
 * than rewritten, with one rule that matters more than it looks:
 *
 *   An invalid OpenRouter key must NEVER surface as 401.
 *
 * SRS 4.7.2's exception flow is explicit — "An invalid key is reported as a
 * server error and does not log the user out." The frontend's axios
 * interceptor clears the session on any 401, so returning 401 here would
 * throw the user to the login screen because of a server-side key problem
 * they have no way to fix. The Python service already maps auth failures to
 * 502; this function must not undo that.
 */
function translateAiError(err, what) {
  const status = err.response?.status;
  const detail = err.response?.data?.detail;

  if (status === 401) {
    // This 401 is OUR key to the AI service, not the OpenRouter key — a
    // mismatch between the two .env files. It has cost real debugging time on
    // this project, so it gets a specific message. Reported as 502: the user
    // is correctly authenticated with us.
    return httpError(
      'The AI service rejected our key. INTERNAL_API_KEY in Backend/.env must match the one in freelance-assistant-ai/.env.',
      502
    );
  }

  // Everything else the AI service says is already phrased for the user:
  // out of credit (402), rate limited (429), provider down (503), key invalid
  // (502), no match record (409), malformed AI output (422).
  if (detail) {
    return httpError(detail, status || 502);
  }

  if (err.code === 'ECONNREFUSED') {
    return httpError(
      `The AI service is not running at ${AI_SERVICE_URL}. Start it with: cd freelance-assistant-ai && python main.py`,
      503
    );
  }
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
    return httpError(
      `${what} took too long and timed out. Free models queue during peak hours — try again in a minute.`,
      504
    );
  }
  return httpError(`${what} failed: ${err.message}`, 502);
}

/** The active resume, with the checks both generation paths need. */
async function requireActiveResume(userId) {
  const resume = await resumeRepository.findActiveByUserId(userId);

  if (!resume) {
    throw httpError(
      'No active resume. Upload one and set it active before generating application content.',
      400
    );
  }
  if (resume.status !== 'processed') {
    throw httpError(
      `Your active resume is still being parsed (status: ${resume.status}). ` +
        'Generation needs its extracted text — wait for parsing to finish.',
      409
    );
  }
  return resume;
}

function requireValidId(value, label) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw httpError(`${label} must be a positive integer.`, 400);
  }
  return id;
}

const proposalService = {
  /** REQ-7.1: generate a cover letter or proposal. Saves nothing (REQ-7.4). */
  async generateContent(userId, { jobId, contentType = 'cover_letter', tone = 'professional' }) {
    const id = requireValidId(jobId, 'job_id');

    if (!CONTENT_TYPES.includes(contentType)) {
      throw httpError(`content_type must be one of: ${CONTENT_TYPES.join(', ')}.`, 400);
    }

    const resume = await requireActiveResume(userId);

    let response;
    try {
      response = await axios.post(
        `${AI_SERVICE_URL}/generate/content`,
        {
          user_id: userId,
          resume_id: resume.resume_id,
          job_id: id,
          content_type: contentType,
          tone: String(tone).slice(0, 40),
        },
        {
          timeout: GENERATE_TIMEOUT_MS,
          headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
        }
      );
    } catch (err) {
      throw translateAiError(err, 'Content generation');
    }

    return {
      ...response.data,
      active_resume: { resume_id: resume.resume_id, original_name: resume.original_name },
    };
  },

  /** REQ-8.1 to REQ-8.4: tailor the active resume for one matched job. */
  async tailorResume(userId, { jobId }) {
    const id = requireValidId(jobId, 'job_id');
    const resume = await requireActiveResume(userId);

    let response;
    try {
      response = await axios.post(
        `${AI_SERVICE_URL}/generate/tailored-resume`,
        { user_id: userId, resume_id: resume.resume_id, job_id: id },
        {
          timeout: GENERATE_TIMEOUT_MS,
          headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
        }
      );
    } catch (err) {
      throw translateAiError(err, 'Resume tailoring');
    }

    // REQ-15.1 — "create a notification when a resume is tailored". Awaited
    // but non-throwing: notificationService.create swallows its own failures,
    // so a tailored resume is never lost because the row announcing it could
    // not be written.
    await notificationService.create(userId, {
      type: notificationService.TYPES.RESUME,
      title: 'Tailored resume ready',
      message: `Your resume was tailored for job #${id}. Open Application Studio to review and save it.`,
      link: '/studio',
    });

    return {
      ...response.data,
      // REQ-8.6: the original resume is untouched. Returned so the UI can say
      // so, rather than the user having to trust it.
      original_resume: { resume_id: resume.resume_id, original_name: resume.original_name },
    };
  },

  /** OpenRouter configuration and remaining free-tier allowance. */
  async getLlmStatus() {
    try {
      const response = await axios.get(`${AI_SERVICE_URL}/llm/status`, {
        timeout: 25000,
        headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
      });
      return response.data;
    } catch (err) {
      // A status widget must never break the page it sits on, so this reports
      // the problem as data instead of throwing.
      const detail =
        err.response?.data?.detail ||
        (err.code === 'ECONNREFUSED' ? 'The AI service is not running.' : err.message);
      return { configured: false, reachable: false, error: detail };
    }
  },

  /** REQ-9.1 / REQ-7.4: persist a generated item once the user clicks Save. */
  async save(userId, { jobId, proposalType, proposalText, modelUsed = null, isMock = false }) {
    if (!proposalRepository.ALLOWED_TYPES.includes(proposalType)) {
      throw httpError(
        `proposal_type must be one of: ${proposalRepository.ALLOWED_TYPES.join(', ')}.`,
        400
      );
    }

    const text = typeof proposalText === 'string' ? proposalText.trim() : '';
    if (!text) {
      throw httpError('There is no text to save.', 400);
    }
    // Generous ceiling, but not unbounded: proposal_text is TEXT, and without
    // a limit a scripted client could push arbitrarily large rows.
    if (text.length > 60000) {
      throw httpError('That text is too long to save (limit 60,000 characters).', 413);
    }

    const job = jobId === null || jobId === undefined || jobId === '' ? null : requireValidId(jobId, 'job_id');

    return proposalRepository.create({
      userId,
      jobId: job,
      proposalType,
      proposalText: text,
      modelUsed: modelUsed ? String(modelUsed).slice(0, 120) : null,
      isMock: Boolean(isMock),
    });
  },

  /** REQ-9.4: list saved items with search and filters. */
  async list(userId, { type = null, status = null, search = null, limit = 20, page = 1 } = {}) {
    if (type && !proposalRepository.ALLOWED_TYPES.includes(type)) {
      throw httpError(`Unknown type filter '${type}'.`, 400);
    }
    if (status && !proposalRepository.ALLOWED_STATUSES.includes(status)) {
      throw httpError(`Unknown status filter '${status}'.`, 400);
    }

    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(limit) || 20));
    const term = typeof search === 'string' && search.trim() ? search.trim().slice(0, 100) : null;

    const { items, total } = await proposalRepository.findFiltered(userId, {
      type,
      status,
      search: term,
      limit: safeSize,
      page: safePage,
    });

    return {
      items,
      counts: await proposalRepository.countsByStatus(userId),
      pagination: {
        page: safePage,
        page_size: safeSize,
        total,
        total_pages: Math.max(1, Math.ceil(total / safeSize)),
      },
    };
  },

  async getOne(userId, proposalId) {
    const id = requireValidId(proposalId, 'proposal_id');
    const item = await proposalRepository.findOneForUser(userId, id);
    // 404 rather than 403: BR-1 means we must not confirm that another user's
    // item exists.
    if (!item) throw httpError('Saved item not found.', 404);
    return item;
  },

  /** REQ-7.5: the user edits generated text. */
  async updateText(userId, proposalId, proposalText) {
    const id = requireValidId(proposalId, 'proposal_id');
    const text = typeof proposalText === 'string' ? proposalText.trim() : '';

    if (!text) throw httpError('The text cannot be empty.', 400);
    if (text.length > 60000) {
      throw httpError('That text is too long to save (limit 60,000 characters).', 413);
    }

    const updated = await proposalRepository.updateText(userId, id, text);
    if (!updated) throw httpError('Saved item not found.', 404);
    return updated;
  },

  /** REQ-9.2 and REQ-9.3: lifecycle transitions, rejecting invalid values. */
  async updateStatus(userId, proposalId, status) {
    const id = requireValidId(proposalId, 'proposal_id');

    // REQ-9.3 and BR-4. Checked here as well as by the database CHECK
    // constraint, so the user gets a readable message naming the four valid
    // values instead of a raw constraint-violation error.
    if (!proposalRepository.ALLOWED_STATUSES.includes(status)) {
      throw httpError(
        `Status must be one of: ${proposalRepository.ALLOWED_STATUSES.join(', ')}.`,
        400
      );
    }

    const updated = await proposalRepository.updateStatus(userId, id, status);
    if (!updated) throw httpError('Saved item not found.', 404);
    return updated;
  },

  /** REQ-9.5: delete a saved item. */
  async remove(userId, proposalId) {
    const id = requireValidId(proposalId, 'proposal_id');
    const deleted = await proposalRepository.remove(userId, id);
    if (!deleted) throw httpError('Saved item not found.', 404);
    return deleted;
  },
};

module.exports = proposalService;
