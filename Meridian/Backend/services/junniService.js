const axios = require('axios');

/**
 * Junni assistant orchestration — SRS 4.14 (REQ-14.1 … REQ-14.5).
 *
 * Thin by design. The Python AI service owns the prompt, the context
 * gathering, and the model call (SRS 4.14.2 step 2: "The AI Service builds a
 * system prompt with this data"). This layer decides who may ask, how often,
 * and how a failure is worded.
 *
 * ── WHY THE HISTORY IS NOT STORED ───────────────────────────────────────
 *
 * SRS 4.14.2 step 3: "The chat history is kept for the session." Not in the
 * database — and SRS 6.1 has no table for it. The browser holds the turns and
 * sends the last ten with each question (REQ-14.4). That also means a user
 * clearing the widget genuinely clears it, with nothing left behind on a
 * server about questions they may have asked in confidence.
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
const CHAT_TIMEOUT_MS = Number(process.env.CHAT_TIMEOUT_MS) || 120000;
const MAX_HISTORY = 10;          // REQ-14.4
const MAX_QUESTION_CHARS = 1500;

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

/**
 * Same rule as proposalService: a provider key problem must never surface as
 * 401, because the frontend's axios interceptor clears the session on 401 and
 * the user would be thrown to the login screen by a server-side configuration
 * fault. SRS 4.14.2's exception flow says so explicitly — "A provider key
 * error does not log the user out."
 */
function translateAiError(err) {
  const status = err.response?.status;
  const detail = err.response?.data?.detail;

  if (status === 401) {
    return httpError(
      'The AI service rejected our key. INTERNAL_API_KEY in Backend/.env must match the one in freelance-assistant-ai/.env.',
      502
    );
  }
  if (detail) return httpError(detail, status || 502);

  if (err.code === 'ECONNREFUSED') {
    return httpError(
      `The AI service is not running at ${AI_SERVICE_URL}. Start it with: cd freelance-assistant-ai && python main.py`,
      503
    );
  }
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
    return httpError('Junni took too long to answer. Try again in a moment.', 504);
  }
  return httpError(`Junni could not answer: ${err.message}`, 502);
}

const junniService = {
  MAX_HISTORY,

  /**
   * @param {number} userId
   * @param {{question: string, history?: Array<{role: string, content: string}>}} input
   */
  async ask(userId, { question, history = [] }) {
    const text = typeof question === 'string' ? question.trim() : '';
    if (!text) {
      throw httpError('Type a question for Junni.', 400);
    }
    if (text.length > MAX_QUESTION_CHARS) {
      throw httpError(
        `That question is ${text.length} characters; the limit is ${MAX_QUESTION_CHARS}.`,
        400
      );
    }

    // REQ-14.4 — exactly the last ten turns, normalised. A client could send
    // anything; the AI service should never have to defend itself against our
    // own frontend.
    const turns = (Array.isArray(history) ? history : [])
      .filter((t) => t && typeof t.content === 'string' && t.content.trim() !== '')
      .slice(-MAX_HISTORY)
      .map((t) => ({
        role: String(t.role).toLowerCase() === 'user' ? 'user' : 'assistant',
        content: t.content.slice(0, 4000),
      }));

    let response;
    try {
      response = await axios.post(
        `${AI_SERVICE_URL}/chat`,
        { user_id: userId, question: text, history: turns },
        {
          timeout: CHAT_TIMEOUT_MS,
          headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
        }
      );
    } catch (err) {
      throw translateAiError(err);
    }

    const data = response.data || {};
    return {
      reply: data.reply || '',
      model_used: data.model_used || null,
      is_mock: Boolean(data.is_mock),
      context_used: data.context_used || null,
    };
  },
};

module.exports = junniService;
