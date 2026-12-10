/**
 * A fake Gmail API, so Module 7 can be tested without a real mailbox.
 *
 *   node scripts/fake_gmail.js 8898
 *
 * Then in Backend/.env:
 *   GMAIL_API_BASE_URL=http://127.0.0.1:8898/
 *
 * WHY THIS EXISTS
 *
 * The sync and send paths are where Module 7's logic actually lives: deciding
 * which messages are new, pulling readable text out of Gmail's nested MIME
 * payloads, assembling an RFC 2822 message with two PDF attachments,
 * refreshing a token after a 401 and retrying exactly once. None of that can
 * be tested against the real API — it would need a live Google account in CI,
 * it would send real email to real people, and you cannot ask Gmail for a 401
 * on demand to check the retry.
 *
 * So the gmail client's rootUrl is pointed here. The code under test is
 * completely unchanged and unaware: it makes ordinary Gmail API calls to what
 * it believes is googleapis.com.
 *
 * POST /__control to script behaviour:
 *   { "messages": [...], "fail_next_with": 401, "fail_message_ids": ["x"] }
 * GET  /__sent  returns everything "sent" through it.
 */

const http = require('http');

const PORT = Number(process.argv[2] || 8898);

const state = {
  profile: { emailAddress: 'wajid.test@gmail.com', messagesTotal: 1234 },
  messages: [],
  sent: [],
  drafts: [],
  failNextWith: null, // one-shot status to return on the next API call
  failMessageIds: [], // message ids that always fail to fetch
  calls: [],
};

/** base64url, as Gmail returns message part bodies. */
const b64url = (s) =>
  Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * A realistic Gmail message payload.
 *
 * Deliberately multipart/alternative with text and HTML siblings, because
 * that is the shape almost all recruiter mail arrives in and it is the shape
 * extractBody() has to get right. A flat text/plain message would test
 * nothing.
 */
function buildMessage(m, index) {
  const headers = [
    { name: 'From', value: m.from || 'recruiter@acme.com' },
    { name: 'To', value: m.to || state.profile.emailAddress },
    { name: 'Subject', value: m.subject || `Message ${index}` },
    { name: 'Date', value: m.date || new Date(Date.now() - index * 86400000).toUTCString() },
    { name: 'Message-ID', value: m.messageIdHeader || `<msg-${m.id || index}@mail.acme.com>` },
  ];

  const text = m.text !== undefined ? m.text : `Plain text body for message ${index}.`;
  const html = m.html !== undefined ? m.html : `<div><p>${text}</p></div>`;

  const parts = [];
  if (m.htmlOnly) {
    parts.push({ mimeType: 'text/html', body: { data: b64url(html), size: html.length } });
  } else if (m.textOnly) {
    parts.push({ mimeType: 'text/plain', body: { data: b64url(text), size: text.length } });
  } else {
    parts.push(
      { mimeType: 'text/plain', body: { data: b64url(text), size: text.length } },
      { mimeType: 'text/html', body: { data: b64url(html), size: html.length } }
    );
  }

  // An attachment-bearing message nests one level deeper, which is the case
  // that breaks a payload reader that assumes a fixed depth.
  const payload = m.withAttachment
    ? {
        mimeType: 'multipart/mixed',
        headers,
        parts: [
          { mimeType: 'multipart/alternative', parts },
          { mimeType: 'application/pdf', filename: 'jd.pdf', body: { attachmentId: 'att1', size: 900 } },
        ],
      }
    : { mimeType: 'multipart/alternative', headers, parts };

  return {
    id: m.id || `gmsg-${index}`,
    threadId: m.threadId || `thr-${index}`,
    snippet: (text || '').slice(0, 100),
    internalDate: String(Date.parse(headers[3].value) || Date.now()),
    labelIds: m.labelIds || ['INBOX'],
    payload,
  };
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** Gmail's error envelope, so the client surfaces the status the way it would live. */
function sendError(res, status, message) {
  send(res, status, { error: { code: status, message, errors: [{ message, reason: 'test' }] } });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });

  req.on('end', () => {
    state.calls.push(`${req.method} ${path}`);

    // ── Test control ────────────────────────────────────────────────
    if (path === '/__control' && req.method === 'POST') {
      const cfg = raw ? JSON.parse(raw) : {};
      if (cfg.messages) state.messages = cfg.messages.map(buildMessage);
      if (cfg.profile) state.profile = cfg.profile;
      state.failNextWith = cfg.fail_next_with ?? null;
      state.failMessageIds = cfg.fail_message_ids || [];
      if (cfg.reset) {
        state.sent = [];
        state.drafts = [];
        state.calls = [];
      }
      return send(res, 200, { ok: true, messages: state.messages.length });
    }

    if (path === '/__sent') {
      return send(res, 200, { sent: state.sent, drafts: state.drafts, calls: state.calls });
    }

    // ── One-shot failure, for the REQ-10.4 retry test ───────────────
    if (state.failNextWith) {
      const status = state.failNextWith;
      state.failNextWith = null;
      return sendError(res, status, `Scripted ${status} from the fake Gmail`);
    }

    // ── Gmail API ───────────────────────────────────────────────────
    if (path === '/gmail/v1/users/me/profile') {
      return send(res, 200, state.profile);
    }

    if (path === '/gmail/v1/users/me/messages' && req.method === 'GET') {
      const max = Number(url.searchParams.get('maxResults') || 100);
      const slice = state.messages.slice(0, max);
      return send(res, 200, {
        messages: slice.map((m) => ({ id: m.id, threadId: m.threadId })),
        resultSizeEstimate: state.messages.length,
      });
    }

    const messageGet = path.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
    if (messageGet && req.method === 'GET') {
      const id = decodeURIComponent(messageGet[1]);
      if (state.failMessageIds.includes(id)) {
        return sendError(res, 500, `Scripted failure fetching ${id}`);
      }
      const found = state.messages.find((m) => m.id === id);
      if (!found) return sendError(res, 404, 'Message not found');
      return send(res, 200, found);
    }

    if (path === '/gmail/v1/users/me/messages/send' && req.method === 'POST') {
      const body = raw ? JSON.parse(raw) : {};
      const decoded = Buffer.from(
        (body.raw || '').replace(/-/g, '+').replace(/_/g, '/'),
        'base64'
      ).toString('utf8');
      const record = {
        id: `sent-${state.sent.length + 1}`,
        threadId: body.threadId || `thr-sent-${state.sent.length + 1}`,
        raw_decoded: decoded,
      };
      state.sent.push(record);
      return send(res, 200, { id: record.id, threadId: record.threadId });
    }

    if (path === '/gmail/v1/users/me/drafts' && req.method === 'POST') {
      const body = raw ? JSON.parse(raw) : {};
      const decoded = Buffer.from(
        (body.message?.raw || '').replace(/-/g, '+').replace(/_/g, '/'),
        'base64'
      ).toString('utf8');
      const record = { id: `draft-${state.drafts.length + 1}`, raw_decoded: decoded };
      state.drafts.push(record);
      return send(res, 200, { id: record.id, message: { id: `dm-${state.drafts.length}` } });
    }

    return sendError(res, 404, `Fake Gmail has no route for ${req.method} ${path}`);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`  Fake Gmail API listening on http://127.0.0.1:${PORT}/`);
  console.log('  Point the backend at it with:  GMAIL_API_BASE_URL=http://127.0.0.1:' + PORT + '/\n');
});
