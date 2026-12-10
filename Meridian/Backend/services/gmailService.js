const { google } = require('googleapis');
const gmailAuthService = require('./gmailAuthService');

/**
 * Gmail API calls: read, send, draft (SRS 4.10, 4.11).
 *
 * Everything here goes through withRetry(), which implements REQ-10.4's
 * "refresh the token and retry once".
 */

// REQ-10.6 caps a sync at 15 emails. Configurable, but the default matches
// the requirement.
const DEFAULT_SYNC_LIMIT = Number(process.env.GMAIL_SYNC_LIMIT || 15);

// REQ-10.6: "shorten each body before AI processing". 3000 characters is what
// SRS 4.10.2 step 3 specifies. It also keeps a 15-email classification batch
// inside a free model's context and its token budget.
const BODY_CHAR_LIMIT = Number(process.env.GMAIL_BODY_CHARS || 3000);

/**
 * What counts as a "job-related email" (REQ-10.6).
 *
 * Gmail does the filtering, not us, for a reason worth stating: the
 * alternative is downloading an entire inbox and deciding locally, which is
 * slower, burns API quota, and means reading mail the user never wanted this
 * feature to touch. A server-side query keeps Meridian's reach narrow — it
 * only ever sees messages that already look like job correspondence.
 *
 * Two halves: subject lines that read like hiring mail, and senders that are
 * job boards or applicant tracking systems. Overridable because every inbox
 * is different and a user in a different market needs different boards.
 */
const DEFAULT_QUERY = [
  '-in:spam -in:trash newer_than:90d',
  '(',
  'subject:(interview OR "your application" OR application OR position OR vacancy',
  'OR role OR offer OR opportunity OR hiring OR candidate OR recruiter',
  'OR shortlisted OR "thank you for applying" OR "next steps")',
  'OR from:(linkedin.com OR indeed.com OR glassdoor.com OR myworkday.com',
  'OR greenhouse.io OR lever.co OR ashbyhq.com OR smartrecruiters.com',
  'OR workable.com OR rozee.pk OR upwork.com OR fiverr.com',
  'OR recruiter OR recruiting OR talent OR careers OR jobs OR hr)',
  ')',
].join(' ');

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function statusOf(err) {
  return err?.response?.status || err?.code || null;
}

/**
 * REQ-10.4: run a Gmail call, and on 401 refresh the token and retry ONCE.
 *
 * Once, not in a loop. If a fresh token still gets 401 the grant is gone —
 * revoked, password changed, or scopes withdrawn — and retrying would spin
 * while the user waits for an error that is not going to change. The second
 * failure is translated into "reconnect Gmail", which is the only thing that
 * actually fixes it.
 */
/**
 * Build the Gmail client, honouring a test-only endpoint override.
 *
 * GMAIL_API_BASE_URL points the client at a local stand-in, the same seam
 * OPENROUTER_BASE_URL gives the LLM gateway. Without it, the sync and send
 * paths — which is where the real logic lives — could only be exercised
 * against a live mailbox, so they would go untested and every change would be
 * a gamble on someone's real mail. Unset in normal use, and the default is
 * googleapis' own.
 */
function gmailClient(auth) {
  const override = (process.env.GMAIL_API_BASE_URL || '').trim();
  return google.gmail({
    version: 'v1',
    auth,
    ...(override ? { rootUrl: override.replace(/\/?$/, '/') } : {}),
  });
}

async function withRetry(userId, fn) {
  const client = await gmailAuthService.getAuthorizedClient(userId);
  const gmail = gmailClient(client);

  try {
    return await fn(gmail);
  } catch (err) {
    if (statusOf(err) !== 401) throw err;

    // One refresh, one retry.
    await gmailAuthService.refreshAccessToken(userId, client);
    const retried = gmailClient(client);

    try {
      return await fn(retried);
    } catch (second) {
      if (statusOf(second) === 401) {
        throw httpError(
          'Gmail rejected the connection even after refreshing the token. ' +
            'The access was most likely revoked from your Google account. Reconnect Gmail from the Emails page.',
          409,
          'GMAIL_RECONNECT_REQUIRED'
        );
      }
      throw second;
    }
  }
}

/** Gmail returns base64url, which Buffer does not decode directly. */
function decodeBody(data) {
  if (!data) return '';
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

/**
 * Pull readable text out of a Gmail payload.
 *
 * The payload is a tree, and the shape varies: a simple message has its text
 * at the root, a typical one is multipart/alternative with text and HTML
 * siblings, and a forwarded or attachment-carrying message nests further. So
 * this walks the whole tree rather than assuming a depth.
 *
 * text/plain is strongly preferred. Recruiter mail is mostly HTML templates,
 * and stripping tags yields navigation, tracking pixels and footer boilerplate
 * that crowd out the actual message — which matters when only the first 3000
 * characters reach the classifier.
 */
function extractBody(payload) {
  if (!payload) return '';

  const plain = [];
  const html = [];

  const walk = (part) => {
    if (!part) return;
    const type = part.mimeType || '';
    const data = part.body?.data;

    if (data && type === 'text/plain') plain.push(decodeBody(data));
    else if (data && type === 'text/html') html.push(decodeBody(data));

    (part.parts || []).forEach(walk);
  };
  walk(payload);

  if (plain.length > 0) return plain.join('\n').trim();

  if (html.length > 0) {
    return html
      .join('\n')
      // Drop script and style bodies before stripping tags, or their contents
      // become "text".
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return '';
}

function headerValue(headers, name) {
  const found = (headers || []).find((h) => (h.name || '').toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

/** "Name <addr@host>" -> "addr@host" */
function bareAddress(value) {
  if (!value) return '';
  const match = value.match(/<([^>]+)>/);
  return (match ? match[1] : value).trim().toLowerCase();
}

/** RFC 2822 message, base64url encoded, which is what Gmail's raw field wants. */
function buildRawMessage({ to, from, subject, body, inReplyTo, references, attachments = [] }) {
  const headers = [`To: ${to}`];
  if (from) headers.push(`From: ${from}`);
  // Encode the subject so non-ASCII survives. An unencoded "Thank you – ..."
  // arrives mangled.
  headers.push(`Subject: =?UTF-8?B?${Buffer.from(subject || '', 'utf8').toString('base64')}?=`);
  headers.push('MIME-Version: 1.0');
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);

  let message;

  if (attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset="UTF-8"');
    headers.push('Content-Transfer-Encoding: base64');
    message =
      headers.join('\r\n') +
      '\r\n\r\n' +
      Buffer.from(body || '', 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  } else {
    const boundary = `meridian_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

    const parts = [
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(body || '', 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    ];

    for (const att of attachments) {
      const content = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content, 'base64');
      parts.push(
        `--${boundary}`,
        `Content-Type: ${att.mimeType || 'application/octet-stream'}; name="${att.filename}"`,
        `Content-Disposition: attachment; filename="${att.filename}"`,
        'Content-Transfer-Encoding: base64',
        '',
        content.toString('base64').replace(/(.{76})/g, '$1\r\n')
      );
    }

    parts.push(`--${boundary}--`, '');
    message = headers.join('\r\n') + '\r\n\r\n' + parts.join('\r\n');
  }

  return Buffer.from(message, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const gmailService = {
  DEFAULT_SYNC_LIMIT,
  BODY_CHAR_LIMIT,
  DEFAULT_QUERY,
  // Exported for the tests, which check header parsing and MIME assembly
  // without a Gmail account.
  _internals: { extractBody, headerValue, bareAddress, buildRawMessage, decodeBody },

  /** The connected account's own address, used as the From and to skip own mail. */
  async getProfile(userId) {
    return withRetry(userId, async (gmail) => {
      const { data } = await gmail.users.getProfile({ userId: 'me' });
      return { emailAddress: data.emailAddress, messagesTotal: data.messagesTotal };
    });
  },

  /** REQ-10.6: recent job-related messages, newest first. */
  async listJobEmails(userId, { limit = DEFAULT_SYNC_LIMIT, query = null } = {}) {
    const q = query || process.env.GMAIL_QUERY || DEFAULT_QUERY;
    const capped = Math.min(Math.max(1, Number(limit) || DEFAULT_SYNC_LIMIT), 50);

    return withRetry(userId, async (gmail) => {
      const { data } = await gmail.users.messages.list({
        userId: 'me',
        q,
        maxResults: capped,
      });
      return { ids: (data.messages || []).map((m) => m.id), estimate: data.resultSizeEstimate || 0, query: q };
    });
  },

  /** One message, normalised and with its body already truncated (REQ-10.6). */
  async getMessage(userId, messageId) {
    return withRetry(userId, async (gmail) => {
      const { data } = await gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'full',
      });

      const headers = data.payload?.headers || [];
      const full = extractBody(data.payload);

      return {
        gmail_message_id: data.id,
        thread_id: data.threadId,
        message_id_header: headerValue(headers, 'Message-ID'),
        subject: headerValue(headers, 'Subject'),
        sender: bareAddress(headerValue(headers, 'From')),
        sender_name: headerValue(headers, 'From'),
        recipient: bareAddress(headerValue(headers, 'To')),
        snippet: data.snippet || '',
        body: full.slice(0, BODY_CHAR_LIMIT),
        body_truncated: full.length > BODY_CHAR_LIMIT,
        message_date: headerValue(headers, 'Date')
          ? new Date(headerValue(headers, 'Date'))
          : data.internalDate
            ? new Date(Number(data.internalDate))
            : null,
        label_ids: data.labelIds || [],
      };
    });
  },

  /** REQ-11.3: save an unsent Gmail draft. */
  async createDraft(userId, { to, subject, body, from, threadId }) {
    const raw = buildRawMessage({ to, from, subject, body });
    return withRetry(userId, async (gmail) => {
      const { data } = await gmail.users.drafts.create({
        userId: 'me',
        requestBody: { message: { raw, ...(threadId ? { threadId } : {}) } },
      });
      return { draft_id: data.id, message_id: data.message?.id };
    });
  },

  /** REQ-11.3 and REQ-11.4: send, optionally as a reply and with attachments. */
  async sendEmail(userId, { to, subject, body, from, threadId, inReplyTo, references, attachments = [] }) {
    const raw = buildRawMessage({ to, from, subject, body, inReplyTo, references, attachments });
    return withRetry(userId, async (gmail) => {
      const { data } = await gmail.users.messages.send({
        userId: 'me',
        requestBody: { raw, ...(threadId ? { threadId } : {}) },
      });
      return { gmail_message_id: data.id, thread_id: data.threadId };
    });
  },

  /** Headers needed to make a reply thread correctly. */
  async getReplyContext(userId, messageId) {
    const msg = await this.getMessage(userId, messageId);
    return {
      to: msg.sender,
      threadId: msg.thread_id,
      inReplyTo: msg.message_id_header,
      references: msg.message_id_header,
      subject: /^re:/i.test(msg.subject || '') ? msg.subject : `Re: ${msg.subject || ''}`.trim(),
      original_body: msg.body,
      original_subject: msg.subject,
    };
  },
};

module.exports = gmailService;
