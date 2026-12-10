const axios = require('axios');
const db = require('../config/db');
const gmailAuthService = require('./gmailAuthService');
const gmailService = require('./gmailService');
const emailRepository = require('../repositories/emailRepository');
const proposalRepository = require('../repositories/proposalRepository');
const resumeRepository = require('../repositories/resumeRepository');
const validators = require('../utils/validators');
const notificationService = require('./notificationService');

/**
 * Communication Hub orchestration (SRS 4.10, 4.11).
 *
 * Named emailSyncService rather than emailService because services/
 * emailService.js already exists and does something unrelated — it sends OTP
 * mail over SMTP. Two files called "email service" doing different things in
 * one folder is how the wrong one gets imported.
 *
 * Division of labour, unchanged from Module 6:
 *   gmailService      - the Gmail API
 *   gmailAuthService  - OAuth and tokens
 *   Python AI service - the two things that need a model
 *   this file         - who may do what, and what gets stored
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
const AI_TIMEOUT_MS = Number(process.env.GENERATE_TIMEOUT_MS || 300000);

const PRESETS = [
  'cold_outreach',
  'follow_up',
  'application',
  'accept_interview',
  'ask_for_update',
  'negotiate_compensation',
  'reply',
];

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function requireValidId(value, label) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw httpError(`${label} must be a positive integer.`, 400);
  }
  return id;
}

/** Same translation rules as Module 6 — see proposalService for the reasoning. */
function translateAiError(err, what) {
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
    return httpError(`${what} took too long and timed out. Try again in a minute.`, 504);
  }
  return httpError(`${what} failed: ${err.message}`, 502);
}

async function callAi(path, body, what) {
  try {
    const { data } = await axios.post(`${AI_SERVICE_URL}${path}`, body, {
      timeout: AI_TIMEOUT_MS,
      headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
    });
    return data;
  } catch (err) {
    throw translateAiError(err, what);
  }
}

/**
 * REQ-11.6, and SRS 4.10.2 step 4 for the sync notification.
 *
 * This used to be a hand-rolled INSERT here. Module 10 moved the writing to
 * notificationService, which every module now shares, so the four REQ-15.1
 * events are produced by one function with one set of rules about truncation
 * and swallowed failures. The signature is unchanged, so the three call sites
 * below did not have to move.
 */
async function notify(userId, { title, message, link = '/emails' }) {
  await notificationService.create(userId, {
    type: notificationService.TYPES.EMAIL,
    title,
    message,
    link,
  });
}

const emailSyncService = {
  PRESETS,

  // ── Connection (REQ-10.1, 10.2, 10.5) ───────────────────────────────

  async getStatus(userId) {
    return gmailAuthService.getStatus(userId);
  },

  getAuthUrl(userId) {
    return gmailAuthService.buildAuthUrl(userId);
  },

  async handleCallback({ code, state }) {
    return gmailAuthService.handleCallback({ code, state });
  },

  async disconnect(userId) {
    const result = await gmailAuthService.disconnect(userId);
    if (!result.removed) {
      throw httpError('Gmail was not connected.', 409, 'GMAIL_NOT_CONNECTED');
    }
    return result;
  },

  // ── Sync and classify (REQ-10.6, 10.7) ──────────────────────────────

  /**
   * Fetch recent job-related mail, classify it, store it.
   *
   * Order matters here. Messages already stored are skipped before anything
   * is fetched, so a repeat sync costs almost nothing, and only NEW messages
   * go to the classifier. Re-classifying mail that was already filed would
   * spend the day's model allowance to produce the same answer.
   */
  async sync(userId, { limit = null, reclassify = false } = {}) {
    const profile = await gmailService.getProfile(userId);
    const { ids, query } = await gmailService.listJobEmails(userId, {
      limit: limit || gmailService.DEFAULT_SYNC_LIMIT,
    });

    if (ids.length === 0) {
      return {
        found: 0,
        fetched: 0,
        classified: 0,
        stored: 0,
        skipped: 0,
        account: profile.emailAddress,
        query,
        message:
          'No job-related emails found in the last 90 days. The search looks for hiring subject ' +
          'lines and known job-board senders — adjust GMAIL_QUERY in Backend/.env to widen it.',
      };
    }

    const existing = reclassify
      ? new Set()
      : await emailRepository.findExistingIds(userId, ids);
    const toFetch = ids.filter((id) => !existing.has(id));

    if (toFetch.length === 0) {
      return {
        found: ids.length,
        fetched: 0,
        classified: 0,
        stored: 0,
        skipped: ids.length,
        account: profile.emailAddress,
        query,
        message: `All ${ids.length} matching emails were already synced.`,
      };
    }

    // Fetch sequentially rather than in parallel. Gmail's per-user rate limit
    // is generous but not unlimited, and 15 concurrent requests is exactly
    // the shape that earns a 429 — which would cost the whole sync to save
    // about a second.
    const fetched = [];
    const fetchFailures = [];
    for (const id of toFetch) {
      try {
        fetched.push(await gmailService.getMessage(userId, id));
      } catch (err) {
        // One unreadable message must not lose the other fourteen.
        fetchFailures.push({ id, error: err.message });
      }
    }

    if (fetched.length === 0) {
      throw httpError(
        `Could not read any of the ${toFetch.length} new emails from Gmail. ` +
          `First error: ${fetchFailures[0]?.error || 'unknown'}`,
        502
      );
    }

    // One batched classification call (REQ-10.7).
    const classification = await callAi(
      '/emails/classify',
      {
        user_id: userId,
        emails: fetched.map((m) => ({
          sender: m.sender || '',
          subject: m.subject || '',
          body: m.body || '',
        })),
      },
      'Email classification'
    );

    const results = classification.results || [];
    const failedIndexes = new Set(classification.failed_indexes || []);

    let stored = 0;
    for (let i = 0; i < fetched.length; i += 1) {
      const msg = fetched[i];
      const label = results[i] || { category: 'other', company: '', summary: '' };

      await emailRepository.upsert({
        userId,
        gmailMessageId: msg.gmail_message_id,
        threadId: msg.thread_id,
        messageIdHeader: msg.message_id_header,
        // Mail the connected account sent is outbound even when it comes back
        // in a search, so the list does not show the user their own replies
        // as if a recruiter had written them.
        direction:
          msg.sender && profile.emailAddress &&
          msg.sender.toLowerCase() === profile.emailAddress.toLowerCase()
            ? 'outbound'
            : 'inbound',
        sender: msg.sender,
        recipient: msg.recipient,
        subject: msg.subject,
        body: msg.body,
        snippet: msg.snippet,
        // REQ-10.7: never NULL. An unclassified email is 'other'.
        category: label.category || 'other',
        companyName: label.company || null,
        summary: label.summary || null,
        messageDate: msg.message_date,
      });
      stored += 1;
    }

    await notify(userId, {
      title: 'Emails synced',
      message:
        `${stored} job-related email${stored === 1 ? '' : 's'} synced and sorted` +
        (failedIndexes.size > 0 ? `, ${failedIndexes.size} could not be classified` : '') +
        '.',
    });

    return {
      found: ids.length,
      fetched: fetched.length,
      classified: fetched.length - failedIndexes.size,
      stored,
      skipped: ids.length - toFetch.length,
      classification_failures: failedIndexes.size,
      fetch_failures: fetchFailures.length,
      llm_failed: Boolean(classification.llm_failed),
      llm_error: classification.llm_error || null,
      model_used: classification.model_used || null,
      is_mock: Boolean(classification.is_mock),
      account: profile.emailAddress,
      query,
    };
  },

  // ── Listing (REQ-10.8) ──────────────────────────────────────────────

  async list(userId, { category = null, search = null, limit = 25, page = 1 } = {}) {
    if (category && !emailRepository.CATEGORIES.includes(category)) {
      throw httpError(
        `Unknown category '${category}'. Valid: ${emailRepository.CATEGORIES.join(', ')}.`,
        400
      );
    }

    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(limit) || 25));
    const term = typeof search === 'string' && search.trim() ? search.trim().slice(0, 100) : null;

    const { items, total } = await emailRepository.findFiltered(userId, {
      category,
      search: term,
      limit: safeSize,
      page: safePage,
    });

    return {
      items,
      counts: await emailRepository.countsByCategory(userId),
      category_labels: emailRepository.CATEGORY_LABELS,
      pagination: {
        page: safePage,
        page_size: safeSize,
        total,
        total_pages: Math.max(1, Math.ceil(total / safeSize)),
      },
    };
  },

  async getOne(userId, emailId) {
    const id = requireValidId(emailId, 'email_id');
    const email = await emailRepository.findOneForUser(userId, id);
    if (!email) throw httpError('Email not found.', 404);
    return email;
  },

  async clearSynced(userId) {
    const removed = await emailRepository.removeInbound(userId);
    return { removed };
  },

  // ── Drafting (REQ-11.1, 11.2) ───────────────────────────────────────

  async draft(userId, { preset = 'follow_up', jobId = null, recipientName = null, company = null, notes = null, replyToEmailId = null }) {
    if (!PRESETS.includes(preset)) {
      throw httpError(`preset must be one of: ${PRESETS.join(', ')}.`, 400);
    }

    // The resume is optional for a reply but valuable everywhere else, so a
    // missing one is not an error here — it just means a less grounded draft.
    const resume = await resumeRepository.findActiveByUserId(userId).catch(() => null);
    const usableResume = resume && resume.status === 'processed' ? resume : null;

    let original = null;
    if (replyToEmailId) {
      const email = await this.getOne(userId, replyToEmailId);
      original = {
        original_sender: email.sender,
        original_subject: email.subject,
        original_body: email.body,
      };
    }

    const data = await callAi(
      '/emails/draft',
      {
        user_id: userId,
        preset,
        resume_id: usableResume ? usableResume.resume_id : null,
        job_id: jobId ? requireValidId(jobId, 'job_id') : null,
        recipient_name: recipientName || null,
        company: company || null,
        notes: notes || null,
        ...(original || {}),
      },
      'Email drafting'
    );

    return {
      ...data,
      grounded_on_resume: Boolean(usableResume),
      resume_note: usableResume
        ? null
        : 'No processed resume is active, so this draft is not grounded in your experience. ' +
          'Upload and activate a resume for better drafts.',
    };
  },

  // ── Sending (REQ-11.3, 11.5, 11.6) ──────────────────────────────────

  /** REQ-11.5: validate the recipient before anything is sent. */
  requireRecipient(to) {
    if (!to || typeof to !== 'string' || !to.trim()) {
      throw httpError('Enter a recipient email address.', 400);
    }
    const address = to.trim();
    if (!validators.isValidEmail(address)) {
      throw httpError(`'${address}' is not a valid email address, so nothing was sent.`, 400);
    }
    return address.toLowerCase();
  },

  requireBody(subject, body) {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) throw httpError('The email body is empty, so nothing was sent.', 400);
    if (text.length > 100000) throw httpError('That email is too long to send.', 413);
    return { subject: (subject || '').toString().trim().slice(0, 300), body: text };
  },

  /** REQ-11.3: save as a Gmail draft. Nothing is sent. */
  async saveDraft(userId, { to, subject, body }) {
    const recipient = this.requireRecipient(to);
    const content = this.requireBody(subject, body);

    const profile = await gmailService.getProfile(userId);
    const result = await gmailService.createDraft(userId, {
      to: recipient,
      from: profile.emailAddress,
      subject: content.subject,
      body: content.body,
    });

    return { ...result, to: recipient, saved_as_draft: true, sent: false };
  },

  /** REQ-11.3: send, optionally as a reply to a synced email. */
  async send(userId, { to, subject, body, replyToEmailId = null }) {
    const content = this.requireBody(subject, body);
    const profile = await gmailService.getProfile(userId);

    let recipient;
    let threadId = null;
    let inReplyTo = null;
    let references = null;
    let finalSubject = content.subject;

    if (replyToEmailId) {
      const original = await this.getOne(userId, replyToEmailId);
      // A reply goes back to whoever wrote it. An explicit `to` still wins,
      // so the user can redirect a reply to a colleague.
      recipient = this.requireRecipient(to || original.sender);
      threadId = original.thread_id || null;
      inReplyTo = original.message_id_header || null;
      references = original.message_id_header || null;
      if (!finalSubject) {
        finalSubject = /^re:/i.test(original.subject || '')
          ? original.subject
          : `Re: ${original.subject || ''}`.trim();
      }
    } else {
      recipient = this.requireRecipient(to);
    }

    if (!finalSubject) {
      throw httpError('Enter a subject line, so nothing was sent.', 400);
    }

    const sent = await gmailService.sendEmail(userId, {
      to: recipient,
      from: profile.emailAddress,
      subject: finalSubject,
      body: content.body,
      threadId,
      inReplyTo,
      references,
    });

    // Record it so the hub shows the whole conversation, not just inbound mail.
    await emailRepository.upsert({
      userId,
      gmailMessageId: sent.gmail_message_id,
      threadId: sent.thread_id,
      direction: 'outbound',
      sender: profile.emailAddress,
      recipient,
      subject: finalSubject,
      body: content.body,
      snippet: content.body.slice(0, 200),
      category: 'other',
      messageDate: new Date(),
    });

    await notify(userId, {
      title: 'Email sent',
      message: `Your email "${finalSubject.slice(0, 80)}" was sent to ${recipient}.`,
    });

    return { ...sent, to: recipient, subject: finalSubject, sent: true };
  },

  // ── Application kit (REQ-11.4) ──────────────────────────────────────

  /** Generate the kit for the preview. Sends nothing (SRS 4.11.2). */
  async buildApplicationKit(userId, { jobId, tone = 'professional' }) {
    const id = requireValidId(jobId, 'job_id');

    const resume = await resumeRepository.findActiveByUserId(userId);
    if (!resume) {
      throw httpError(
        'No active resume. Upload one and set it active before building an application kit.',
        400
      );
    }
    if (resume.status !== 'processed') {
      throw httpError(
        `Your active resume is still being parsed (status: ${resume.status}).`,
        409
      );
    }

    const data = await callAi(
      '/generate/application-kit',
      { user_id: userId, resume_id: resume.resume_id, job_id: id, tone },
      'Application kit generation'
    );

    // The PDF bytes stay on the server between preview and send. Returning
    // megabytes of base64 to the browser only for it to post them straight
    // back would be wasteful and would let a client substitute the
    // attachments after the preview it approved.
    return {
      ...data,
      attachments: (data.attachments || []).map((a) => ({
        filename: a.filename,
        mime_type: a.mime_type,
        size_bytes: Math.floor(((a.content_base64 || '').length * 3) / 4),
      })),
      _attachments: data.attachments || [],
    };
  },

  /**
   * REQ-11.4: send the kit with both PDFs attached.
   *
   * Regenerates rather than trusting attachments posted by the client. It
   * costs two more model requests, which is why the UI warns, but it means
   * the recruiter receives documents this server produced from the user's own
   * resume — not whatever a request body happened to contain.
   */
  async sendApplicationKit(userId, { jobId, to, subject, body, tone = 'professional' }) {
    const recipient = this.requireRecipient(to);
    const kit = await this.buildApplicationKit(userId, { jobId, tone });

    const content = this.requireBody(
      subject || `Application: ${kit.job?.title || 'the advertised role'}`,
      body || kit.cover_letter_text
    );

    const profile = await gmailService.getProfile(userId);

    const sent = await gmailService.sendEmail(userId, {
      to: recipient,
      from: profile.emailAddress,
      subject: content.subject,
      body: content.body,
      attachments: kit._attachments.map((a) => ({
        filename: a.filename,
        mimeType: a.mime_type,
        content: a.content_base64,
      })),
    });

    await emailRepository.upsert({
      userId,
      gmailMessageId: sent.gmail_message_id,
      threadId: sent.thread_id,
      direction: 'outbound',
      sender: profile.emailAddress,
      recipient,
      subject: content.subject,
      body: content.body,
      snippet: content.body.slice(0, 200),
      category: 'other',
      companyName: kit.job?.company || null,
      messageDate: new Date(),
    });

    // SRS 4.11.2 step 3: the kit is saved in History with status "sent".
    let savedProposalId = null;
    try {
      const saved = await proposalRepository.create({
        userId,
        jobId: Number(jobId),
        proposalType: 'application_kit',
        proposalText:
          `=== COVER LETTER ===\n${kit.cover_letter_text}\n\n` +
          `=== TAILORED RESUME ===\n${kit.tailored_resume_text}`,
        modelUsed: kit.model_used || null,
        isMock: Boolean(kit.is_mock),
      });
      savedProposalId = saved.proposal_id;
      await proposalRepository.updateStatus(userId, saved.proposal_id, 'sent');
    } catch (err) {
      // The email is already gone. Failing the request now would tell the user
      // their application was not sent when it was — far worse than a missing
      // history row, which is reported instead.
      console.error(`  Application kit history write failed: ${err.message}`);
    }

    await notify(userId, {
      title: 'Application sent',
      message: `Your application for ${kit.job?.title || 'the role'} was emailed to ${recipient} with 2 PDF attachments.`,
      link: '/studio',
    });

    return {
      ...sent,
      to: recipient,
      subject: content.subject,
      attachments: (kit._attachments || []).map((a) => a.filename),
      saved_proposal_id: savedProposalId,
      history_saved: savedProposalId !== null,
      sent: true,
    };
  },
};

module.exports = emailSyncService;
