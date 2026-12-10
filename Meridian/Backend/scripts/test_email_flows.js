/**
 * End-to-end tests for Module 7: the Communication Hub.
 *
 *   node scripts/test_email_flows.js
 *
 * Start these first:
 *   cd Backend                 && npm run dev
 *   cd freelance-assistant-ai  && python main.py
 *   node scripts/fake_gmail.js 8898
 *   node scripts/fake_openrouter.py 8899     (optional, for classification)
 *
 * And in Backend/.env:
 *   GMAIL_API_BASE_URL=http://127.0.0.1:8898/
 *
 * WHY A FAKE GMAIL
 *
 * Everything that matters in this module happens in the paths a real mailbox
 * would make untestable: pulling readable text out of nested MIME payloads,
 * deciding which messages are new, assembling an RFC 2822 message with two
 * PDF attachments, and refreshing a token after a 401 and retrying exactly
 * once. You cannot ask Gmail for a 401 on demand, and a test that sends real
 * mail to real recruiters is not a test anyone should run twice.
 *
 * The OAuth token exchange is the one thing not driven through HTTP: it would
 * need Google's token endpoint. Tokens are inserted through the repository
 * instead, which exercises the encryption path directly and is the stricter
 * check anyway.
 */

require('dotenv').config();
const db = require('../config/db');
const tokenCrypto = require('../utils/tokenCrypto');
const gmailTokenRepository = require('../repositories/gmailTokenRepository');
const gmailAuthService = require('../services/gmailAuthService');
const gmailService = require('../services/gmailService');
const jwt = require('jsonwebtoken');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const FAKE_GMAIL = (process.env.GMAIL_API_BASE_URL || 'http://127.0.0.1:8898/').replace(/\/$/, '');
const FAKE_OPENROUTER = process.env.OPENROUTER_BASE_URL_TEST || 'http://127.0.0.1:8899';
const PASSWORD = 'TestPassword123';

let passed = 0;
let failed = 0;
let skipped = 0;
let gmailAvailable = false;
let llmAvailable = false;
const createdEmails = [];

const ok = (n, d = '') => { passed += 1; console.log(`  PASS  ${n}${d ? ` — ${d}` : ''}`); };
const bad = (n, d = '') => { failed += 1; console.log(`  FAIL  ${n}${d ? ` — ${d}` : ''}`); };
const skip = (n, d) => { skipped += 1; console.log(`  SKIP  ${n} — ${d}`); };
const is = (n, actual, expected) =>
  actual === expected
    ? ok(n)
    : bad(n, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

async function api(method, p, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: res.status, data };
}

async function control(cfg) {
  const res = await fetch(`${FAKE_GMAIL}/__control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  });
  return res.ok;
}

async function sentMail() {
  const res = await fetch(`${FAKE_GMAIL}/__sent`);
  return res.json();
}

/**
 * Script the fake OpenRouter's next reply.
 *
 * The draft endpoint expects JSON, so the generic canned prose the fake serves
 * by default is correctly rejected as malformed. Both outcomes are worth
 * testing, so the reply is set per case rather than left to the default.
 */
async function scriptLlm(text) {
  if (!llmAvailable) return false;
  try {
    const res = await fetch(`${FAKE_OPENROUTER}/__control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ script: [{ status: 200, text }] }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function makeUser(labelText) {
  const email = `${labelText}_${Date.now()}_${Math.floor(Math.random() * 1e4)}@example.com`;
  createdEmails.push(email);
  await api('POST', '/auth/signup-otp', {
    body: { full_name: `${labelText} User`, email, password: PASSWORD },
  });
  const { rows } = await db.query(
    `SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER($1)
      AND purpose='SIGNUP' ORDER BY created_at DESC LIMIT 1`,
    [email]
  );
  if (!rows[0]) throw new Error(`could not create ${labelText}`);
  const r = await api('POST', '/auth/verify-signup-otp', {
    body: { email, otp: rows[0].otp_code },
  });
  if (!r.data?.token) throw new Error(`could not verify ${labelText}: ${r.data?.message}`);
  return { email, token: r.data.token, userId: r.data.user.user_id };
}

/** Make a user look connected, without Google's token endpoint. */
async function connectGmail(userId, { withRefresh = true, expired = false } = {}) {
  await gmailTokenRepository.upsert({
    userId,
    accessToken: `ya29.fake-access-${userId}`,
    refreshToken: withRefresh ? `1//fake-refresh-${userId}` : null,
    scope: gmailAuthService.SCOPES.join(' '),
    expiryDate: expired ? Date.now() - 60_000 : Date.now() + 3_600_000,
  });
}

// ── Encryption at rest (REQ-10.3) ───────────────────────────────────────

function testCrypto() {
  console.log('\n── Token encryption (REQ-10.3) ──');

  is('a key is configured', tokenCrypto.isConfigured(), true);

  const secret = 'ya29.a-real-looking-access-token-value';
  const a = tokenCrypto.encrypt(secret);
  is('round trip returns the original', tokenCrypto.decrypt(a), secret);

  // THE important property. GCM reuses of (key, IV) leak the authentication
  // subkey, which lets an attacker forge tags. Every encryption must draw a
  // fresh IV, so encrypting the SAME value twice must differ.
  const b = tokenCrypto.encrypt(secret);
  a.iv !== b.iv
    ? ok('same plaintext twice -> different IV')
    : bad('same plaintext twice -> different IV', 'IV REUSE — this breaks GCM');
  a.ciphertext !== b.ciphertext
    ? ok('same plaintext twice -> different ciphertext')
    : bad('same plaintext twice -> different ciphertext', 'deterministic output means IV reuse');

  is('IV is 96 bits', Buffer.from(a.iv, 'hex').length, 12);
  is('auth tag is 128 bits', Buffer.from(a.authTag, 'hex').length, 16);

  // Authentication: every field must be tamper-evident.
  for (const field of ['ciphertext', 'iv', 'authTag']) {
    const tampered = { ...a };
    tampered[field] = tampered[field].slice(0, -2) + (tampered[field].slice(-2) === 'ff' ? '00' : 'ff');
    try {
      tokenCrypto.decrypt(tampered);
      bad(`tampering with ${field} is detected`, 'decrypted anyway');
    } catch (err) {
      err.code === 'TOKEN_DECRYPT_FAILED'
        ? ok(`tampering with ${field} is detected`)
        : bad(`tampering with ${field} is detected`, err.message);
    }
  }

  // A wrong key must not silently produce garbage.
  const realKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = 'f'.repeat(64);
  tokenCrypto._resetKeyCache();
  try {
    tokenCrypto.decrypt(a);
    bad('a different key cannot decrypt', 'decrypted with the wrong key');
  } catch {
    ok('a different key cannot decrypt');
  }

  // A malformed key must fail loudly rather than quietly weakening AES.
  for (const [name, value] of [
    ['too short', 'abc123'],
    ['not hex', 'z'.repeat(64)],
    ['empty', ''],
    ['16 bytes (would be AES-128)', '0'.repeat(32)],
  ]) {
    process.env.TOKEN_ENCRYPTION_KEY = value;
    tokenCrypto._resetKeyCache();
    try {
      tokenCrypto.encrypt('x');
      bad(`a key that is ${name} is rejected`, 'accepted it');
    } catch {
      ok(`a key that is ${name} is rejected`);
    }
  }

  process.env.TOKEN_ENCRYPTION_KEY = realKey;
  tokenCrypto._resetKeyCache();
  is('the real key still works after the swaps', tokenCrypto.decrypt(a), secret);
}

// ── Storage: ciphertext only (REQ-10.3) ─────────────────────────────────

async function testStorage(user) {
  console.log('\n── Token storage ──');

  await connectGmail(user.userId);

  const { rows } = await db.query(
    `SELECT access_token_enc, refresh_token_enc, token_iv, token_auth_tag,
            refresh_token_iv, refresh_token_auth_tag
       FROM gmail_tokens WHERE user_id = $1`,
    [user.userId]
  );
  const row = rows[0];
  row ? ok('a row was stored') : bad('a row was stored');

  // The whole point of the feature: a plaintext token must never reach a column.
  const plaintext = `ya29.fake-access-${user.userId}`;
  !row.access_token_enc.includes(plaintext)
    ? ok('the access token is NOT stored in plaintext')
    : bad('the access token is NOT stored in plaintext', 'PLAINTEXT TOKEN IN THE DATABASE');
  !String(row.refresh_token_enc).includes('1//fake-refresh')
    ? ok('the refresh token is NOT stored in plaintext')
    : bad('the refresh token is NOT stored in plaintext', 'PLAINTEXT TOKEN IN THE DATABASE');

  /^[0-9a-f]+$/.test(row.access_token_enc)
    ? ok('stored ciphertext is hex')
    : bad('stored ciphertext is hex', row.access_token_enc.slice(0, 20));

  // Migration 012's reason for existing: the two tokens must not share an IV.
  row.token_iv !== row.refresh_token_iv
    ? ok('access and refresh tokens use DIFFERENT IVs (migration 012)')
    : bad(
        'access and refresh tokens use DIFFERENT IVs (migration 012)',
        'SHARED IV — this leaks the GCM authentication subkey'
      );
  row.token_auth_tag !== row.refresh_token_auth_tag
    ? ok('each ciphertext has its own auth tag')
    : bad('each ciphertext has its own auth tag');

  const loaded = await gmailTokenRepository.findByUserId(user.userId);
  is('reading back decrypts the access token', loaded.accessToken, plaintext);
  is('reading back decrypts the refresh token', loaded.refreshToken, `1//fake-refresh-${user.userId}`);

  // Google omits the refresh token on a repeat consent. Re-upserting without
  // one must KEEP the stored one, or the connection dies at the next expiry.
  await gmailTokenRepository.upsert({
    userId: user.userId,
    accessToken: 'ya29.second-access',
    refreshToken: null,
    scope: 'x',
    expiryDate: Date.now() + 3_600_000,
  });
  const after = await gmailTokenRepository.findByUserId(user.userId);
  is('a re-connect without a refresh token keeps the old one', after.refreshToken, `1//fake-refresh-${user.userId}`);
  is('the access token was replaced', after.accessToken, 'ya29.second-access');

  const status = await gmailTokenRepository.getStatus(user.userId);
  is('status reports connected', status.connected, true);
  is('status reports a refresh token exists', status.has_refresh_token, true);

  await connectGmail(user.userId); // restore a known state
}

// ── OAuth URL and state (REQ-10.1, REQ-10.2) ────────────────────────────

async function testOAuthState(user) {
  console.log('\n── OAuth URL and state token (REQ-10.1, REQ-10.2) ──');

  const { url, state } = gmailAuthService.buildAuthUrl(user.userId);

  url.startsWith('https://accounts.google.com/')
    ? ok('the consent URL points at Google')
    : bad('the consent URL points at Google', url.slice(0, 60));
  url.includes('access_type=offline')
    ? ok('asks for offline access, so a refresh token is issued')
    : bad('asks for offline access', 'without this the connection dies in an hour');
  url.includes('prompt=consent')
    ? ok('forces the consent prompt, so a reconnect restores the refresh token')
    : bad('forces the consent prompt');

  const allScopes = gmailAuthService.SCOPES.every((s) => url.includes(encodeURIComponent(s)));
  allScopes ? ok('requests all three scopes (REQ-10.1)') : bad('requests all three scopes');
  !url.includes('gmail.modify')
    ? ok('does NOT request a broader scope than needed')
    : bad('does NOT request a broader scope than needed', 'modify allows deleting mail');

  is('a valid state resolves to its user', gmailAuthService.verifyState(state), user.userId);

  // state is the only identity on the callback, so forgery has to fail.
  const forgeries = {
    garbage: 'not.a.token',
    empty: '',
    'wrong signature': jwt.sign(
      { user_id: 999, purpose: 'gmail_oauth_state' },
      'a-different-secret'
    ),
    'an ordinary login JWT': jwt.sign({ user_id: 999 }, process.env.JWT_SECRET),
    'right secret, wrong purpose': jwt.sign(
      { user_id: 999, purpose: 'something_else' },
      process.env.JWT_SECRET
    ),
    'no user id': jwt.sign({ purpose: 'gmail_oauth_state' }, process.env.JWT_SECRET),
    expired: jwt.sign(
      { user_id: 999, purpose: 'gmail_oauth_state' },
      process.env.JWT_SECRET,
      { expiresIn: -10 }
    ),
  };

  for (const [name, value] of Object.entries(forgeries)) {
    try {
      gmailAuthService.verifyState(value);
      bad(`state rejects ${name}`, 'ACCEPTED — this allows account takeover of the Gmail link');
    } catch {
      ok(`state rejects ${name}`);
    }
  }

  // Two state tokens for the same user must differ, or one could be replayed.
  const second = gmailAuthService.buildAuthUrl(user.userId).state;
  second !== state ? ok('each state token is unique (nonce)') : bad('each state token is unique');
}

// ── The callback route (REQ-10.2) ───────────────────────────────────────

async function testCallbackRoute() {
  console.log('\n── The OAuth callback route ──');

  // It must be reachable WITHOUT a JWT — Google sends a plain browser
  // navigation with no Authorization header.
  let r = await api('GET', '/emails/oauth/callback?error=access_denied');
  r.status !== 401
    ? ok('the callback is reachable without a token')
    : bad('the callback is reachable without a token', 'a JWT requirement makes the flow impossible');
  is('a cancelled consent answers 200 with a page', r.status, 200);
  String(r.data?._raw || '').includes('cancelled')
    ? ok('says the user cancelled (SRS alternate flow)')
    : bad('says the user cancelled', String(r.data?._raw || '').slice(0, 90));

  // A bad state must not store anything.
  const before = await db.query('SELECT COUNT(*)::int n FROM gmail_tokens');
  r = await api('GET', '/emails/oauth/callback?code=fake-code&state=forged.state.token');
  r.status >= 400
    ? ok('a forged state is refused')
    : bad('a forged state is refused', `got ${r.status}`);
  const after = await db.query('SELECT COUNT(*)::int n FROM gmail_tokens');
  is('a refused callback stores no token', after.rows[0].n, before.rows[0].n);

  r = await api('GET', '/emails/oauth/callback');
  r.status >= 400 ? ok('a callback with no parameters is refused') : bad('a callback with no parameters is refused');
}

// ── Sync and classification (REQ-10.6, REQ-10.7) ────────────────────────

async function testSync(user) {
  console.log('\n── Sync and classification (REQ-10.6, REQ-10.7) ──');

  if (!gmailAvailable) {
    skip('sync', 'fake Gmail not running');
    return null;
  }

  await connectGmail(user.userId);
  await db.query('DELETE FROM emails WHERE user_id = $1', [user.userId]);

  await control({
    reset: true,
    profile: { emailAddress: 'wajid.test@gmail.com', messagesTotal: 500 },
    messages: [
      { id: 'm1', from: 'hr@acme.com', subject: 'Interview invitation — Backend Developer', text: 'We would like to invite you to an interview on Monday.' },
      { id: 'm2', from: 'noreply@linkedin.com', subject: '5 new jobs for you', htmlOnly: true, html: '<html><head><style>p{color:red}</style></head><body><p>Jobs you may like</p><script>alert(1)</script></body></html>' },
      { id: 'm3', from: 'talent@beta.io', subject: 'Your application', text: 'Unfortunately we are moving forward with other candidates.', withAttachment: true },
      { id: 'm4', from: 'ceo@gamma.co', subject: 'Offer of employment', textOnly: true, text: 'We are pleased to offer you the position.' },
      { id: 'm5', from: 'wajid.test@gmail.com', subject: 'Re: my application', text: 'Following up on my application.' },
    ],
  });

  let r = await api('POST', '/emails/sync', { token: user.token, body: {} });

  if (r.status !== 200) {
    bad('sync succeeds', `${r.status} ${r.data?.message}`);
    return null;
  }
  ok('sync succeeds');

  is('found all five messages', r.data.found, 5);
  is('fetched all five', r.data.fetched, 5);
  is('stored all five', r.data.stored, 5);
  is('reports the connected account', r.data.account, 'wajid.test@gmail.com');

  const { rows } = await db.query(
    'SELECT gmail_message_id, direction, category, body, subject, thread_id, message_id_header FROM emails WHERE user_id = $1 ORDER BY gmail_message_id',
    [user.userId]
  );
  is('five rows stored', rows.length, 5);

  // REQ-10.7: never NULL, even when the classifier failed.
  rows.every((x) => x.category)
    ? ok('every email has a category (never NULL)')
    : bad('every email has a category', JSON.stringify(rows.map((x) => x.category)));

  const valid = ['interview_invite', 'rejection', 'offer', 'action_required', 'other'];
  rows.every((x) => valid.includes(x.category))
    ? ok('every category is one of the five SRS values')
    : bad('every category is one of the five SRS values', JSON.stringify(rows.map((x) => x.category)));

  // The connected account's own mail is outbound, not a recruiter writing in.
  const own = rows.find((x) => x.gmail_message_id === 'm5');
  is("the user's own message is marked outbound", own?.direction, 'outbound');
  const inbound = rows.find((x) => x.gmail_message_id === 'm1');
  is("a recruiter's message is marked inbound", inbound?.direction, 'inbound');

  // Body extraction across the three payload shapes.
  inbound?.body?.includes('invite you to an interview')
    ? ok('text/plain body extracted from multipart/alternative')
    : bad('text/plain body extracted', String(inbound?.body).slice(0, 80));

  const htmlOnly = rows.find((x) => x.gmail_message_id === 'm2');
  htmlOnly?.body?.includes('Jobs you may like')
    ? ok('HTML-only body extracted as readable text')
    : bad('HTML-only body extracted', String(htmlOnly?.body).slice(0, 80));
  !/<p>|<script|alert\(1\)|color:red/.test(htmlOnly?.body || '')
    ? ok('HTML tags, scripts and styles are stripped from the body')
    : bad('HTML tags, scripts and styles are stripped', String(htmlOnly?.body).slice(0, 110));

  const nested = rows.find((x) => x.gmail_message_id === 'm3');
  nested?.body?.includes('moving forward with other candidates')
    ? ok('body extracted from a nested attachment-bearing payload')
    : bad('body extracted from a nested payload', String(nested?.body).slice(0, 80));

  const textOnly = rows.find((x) => x.gmail_message_id === 'm4');
  textOnly?.body?.includes('pleased to offer')
    ? ok('body extracted from a text/plain-only payload')
    : bad('body extracted from text/plain-only', String(textOnly?.body).slice(0, 80));

  rows.every((x) => x.thread_id)
    ? ok('thread ids stored, so replies can thread')
    : bad('thread ids stored');
  rows.every((x) => x.message_id_header)
    ? ok('Message-ID headers stored, needed for In-Reply-To')
    : bad('Message-ID headers stored');

  // A second sync must be idempotent and must not re-classify.
  r = await api('POST', '/emails/sync', { token: user.token, body: {} });
  is('a repeat sync stores nothing new', r.data.stored, 0);
  is('a repeat sync reports them as already synced', r.data.skipped, 5);
  const { rows: after } = await db.query(
    'SELECT COUNT(*)::int n FROM emails WHERE user_id = $1',
    [user.userId]
  );
  is('no duplicate rows after a repeat sync', after[0].n, 5);

  // REQ-10.6: the body is truncated before it reaches the classifier.
  await control({
    messages: [{ id: 'big', from: 'hr@acme.com', subject: 'Long', textOnly: true, text: 'A'.repeat(9000) }],
  });
  await api('POST', '/emails/sync', { token: user.token, body: {} });
  const { rows: bigRows } = await db.query(
    "SELECT LENGTH(body) AS len FROM emails WHERE user_id = $1 AND gmail_message_id = 'big'",
    [user.userId]
  );
  Number(bigRows[0]?.len) <= Number(process.env.GMAIL_BODY_CHARS || 3000)
    ? ok('long bodies are truncated (REQ-10.6)', `${bigRows[0]?.len} chars`)
    : bad('long bodies are truncated', `${bigRows[0]?.len} chars`);

  return true;
}

// ── One bad message must not lose the batch ─────────────────────────────

async function testPartialFailure(user) {
  console.log('\n── Resilience ──');

  if (!gmailAvailable) {
    skip('partial failure handling', 'fake Gmail not running');
    return;
  }

  await db.query('DELETE FROM emails WHERE user_id = $1', [user.userId]);
  await control({
    reset: true,
    messages: [
      { id: 'good1', from: 'a@x.com', subject: 'One', textOnly: true, text: 'First.' },
      { id: 'broken', from: 'b@x.com', subject: 'Two', textOnly: true, text: 'Second.' },
      { id: 'good2', from: 'c@x.com', subject: 'Three', textOnly: true, text: 'Third.' },
    ],
    fail_message_ids: ['broken'],
  });

  const r = await api('POST', '/emails/sync', { token: user.token, body: {} });
  is('sync still succeeds with one unreadable message', r.status, 200);
  is('the two readable messages were stored', r.data.stored, 2);
  is('the failure is reported', r.data.fetch_failures, 1);

  // REQ-10.4: a 401 is refreshed and retried ONCE, transparently.
  await control({ reset: true, messages: [{ id: 'after401', from: 'd@x.com', subject: 'After', textOnly: true, text: 'Body.' }], fail_next_with: 401 });
  const retry = await api('POST', '/emails/sync', { token: user.token, body: {} });
  // The refresh itself calls Google's token endpoint, which the fake does not
  // serve, so this asserts the retry was ATTEMPTED and reported honestly
  // rather than swallowed.
  retry.status === 200
    ? ok('a 401 was refreshed and the call retried (REQ-10.4)')
    : retry.data?.message?.toLowerCase().includes('reconnect')
      ? ok('a 401 that cannot be refreshed asks the user to reconnect (REQ-10.4)', `${retry.status}`)
      : bad('a 401 is handled per REQ-10.4', `${retry.status} ${retry.data?.message}`);
}

// ── Listing and filtering (REQ-10.8) ────────────────────────────────────

async function testListing(user) {
  console.log('\n── Listing and filters (REQ-10.8) ──');

  await db.query('DELETE FROM emails WHERE user_id = $1', [user.userId]);
  const seed = [
    ['e1', 'interview_invite', 'Acme Corp', 'hr@acme.com', 'Interview on Monday'],
    ['e2', 'rejection', 'Beta Ltd', 'talent@beta.io', 'Not moving forward'],
    ['e3', 'offer', 'Gamma Inc', 'ceo@gamma.co', 'Offer attached'],
    ['e4', 'action_required', 'Acme Corp', 'hr@acme.com', 'Please send your portfolio'],
    ['e5', 'other', null, 'noreply@linkedin.com', 'Jobs for you'],
  ];
  for (const [id, cat, company, sender, subject] of seed) {
    await db.query(
      `INSERT INTO emails (user_id, gmail_message_id, direction, sender, subject, body,
                           category, company_name, summary, message_date, synced_at)
       VALUES ($1,$2,'inbound',$3,$4,'body text',$5,$6,'a summary',NOW(),NOW())`,
      [user.userId, id, sender, subject, cat, company]
    );
  }

  let r = await api('GET', '/emails', { token: user.token });
  is('list returns 200', r.status, 200);
  is('all five are listed', (r.data.items || []).length, 5);
  is('counts total is right', r.data.counts?.total, 5);
  is('counts are per category', r.data.counts?.interview_invite, 1);
  r.data.category_labels?.interview_invite === 'Interview Invite'
    ? ok('human labels are supplied for the five categories')
    : bad('human labels are supplied', JSON.stringify(r.data.category_labels));

  for (const cat of ['interview_invite', 'rejection', 'offer', 'action_required', 'other']) {
    r = await api('GET', `/emails?category=${cat}`, { token: user.token });
    const items = r.data.items || [];
    items.length === 1 && items[0].category === cat
      ? ok(`filter by ${cat} works (REQ-10.8)`)
      : bad(`filter by ${cat} works`, `${items.length} results`);
  }

  r = await api('GET', '/emails?category=not_a_category', { token: user.token });
  is('an unknown category filter is rejected', r.status, 400);

  r = await api('GET', '/emails?search=Acme', { token: user.token });
  is('search by company finds both Acme emails', (r.data.items || []).length, 2);

  r = await api('GET', '/emails?search=linkedin', { token: user.token });
  is('search by sender works', (r.data.items || []).length, 1);

  r = await api('GET', '/emails?search=ZZZnothing', { token: user.token });
  is('a search with no hits returns empty', (r.data.items || []).length, 0);

  // SRS 4.10.2 step 5: an email is linked to a saved application when the
  // company names match.
  const { rows: jobRows } = await db.query(
    `INSERT INTO jobs (title, company, description, job_url, source, fetched_at)
     VALUES ('Backend Developer','Acme Corporation Pvt Ltd','x',$1,'sample',NOW())
     RETURNING job_id`,
    [`https://example.com/link-test-${Date.now()}`]
  );
  await db.query(
    `INSERT INTO proposals (user_id, job_id, proposal_type, proposal_text, status)
     VALUES ($1,$2,'cover_letter','text','sent')`,
    [user.userId, jobRows[0].job_id]
  );

  r = await api('GET', '/emails?search=Acme', { token: user.token });
  const linked = (r.data.items || []).filter((x) => x.linked_proposal_id);
  linked.length > 0
    ? ok('an email is linked to a saved application by company name', linked[0].linked_job_title)
    : bad('an email is linked to a saved application by company name');

  r = await api('GET', '/emails?page_size=2&page=1', { token: user.token });
  is('pagination limits the page', (r.data.items || []).length, 2);
  is('pagination reports the total', r.data.pagination?.total, 5);
}

// ── Drafting, sending, validation (REQ-11.1 to REQ-11.6) ────────────────

async function testSendingAndDrafting(user) {
  console.log('\n── Drafting and sending (REQ-11.1 to REQ-11.6) ──');

  if (!gmailAvailable) {
    skip('drafting and sending', 'fake Gmail not running');
    return;
  }

  await connectGmail(user.userId);
  await control({ reset: true, messages: [] });

  // REQ-11.5: the recipient is validated BEFORE anything is sent.
  for (const [name, to] of [
    ['empty', ''],
    ['missing @', 'notanemail'],
    ['no domain dot', 'someone@localhost'],
    ['spaces', 'a b@c.com'],
    ['only a domain', '@acme.com'],
  ]) {
    const r = await api('POST', '/emails/send', {
      token: user.token,
      body: { to, subject: 'Hi', body: 'Hello there.' },
    });
    r.status === 400
      ? ok(`an invalid recipient (${name}) is rejected (REQ-11.5)`)
      : bad(`an invalid recipient (${name}) is rejected`, `got ${r.status}`);
  }

  let after = await sentMail();
  is('no email was sent while validating recipients', after.sent.length, 0);

  // Empty body.
  let r = await api('POST', '/emails/send', {
    token: user.token,
    body: { to: 'hr@acme.com', subject: 'Hi', body: '   ' },
  });
  is('an empty body is rejected', r.status, 400);

  r = await api('POST', '/emails/send', {
    token: user.token,
    body: { to: 'hr@acme.com', subject: '', body: 'Hello.' },
  });
  is('a missing subject is rejected', r.status, 400);

  // A real send.
  const notifBefore = await db.query(
    'SELECT COUNT(*)::int n FROM notifications WHERE user_id = $1',
    [user.userId]
  );

  r = await api('POST', '/emails/send', {
    token: user.token,
    body: { to: 'HR@Acme.com', subject: 'Following up on my application', body: 'Hello,\n\nJust checking in.\n\nBest,\nAbdul' },
  });
  is('a valid email sends', r.status, 200);
  is('the recipient is normalised to lower case', r.data?.to, 'hr@acme.com');

  after = await sentMail();
  is('exactly one message reached Gmail', after.sent.length, 1);

  const raw = after.sent[0]?.raw_decoded || '';
  raw.includes('To: hr@acme.com') ? ok('the To header is set') : bad('the To header is set', raw.slice(0, 80));
  raw.includes('From: wajid.test@gmail.com')
    ? ok('the From header is the connected account')
    : bad('the From header is the connected account');
  raw.includes('=?UTF-8?B?')
    ? ok('the subject is MIME-encoded, so non-ASCII survives')
    : bad('the subject is MIME-encoded');
  raw.includes('Content-Type: text/plain; charset="UTF-8"')
    ? ok('the body is sent as UTF-8 text')
    : bad('the body is sent as UTF-8 text');

  const { rows: outbound } = await db.query(
    "SELECT direction, recipient, subject FROM emails WHERE user_id = $1 AND direction = 'outbound' ORDER BY email_id DESC LIMIT 1",
    [user.userId]
  );
  outbound[0] ? ok('the sent email is recorded in the hub') : bad('the sent email is recorded');
  is('recorded as outbound', outbound[0]?.direction, 'outbound');

  // REQ-11.6: a notification after sending.
  const notifAfter = await db.query(
    'SELECT COUNT(*)::int n FROM notifications WHERE user_id = $1',
    [user.userId]
  );
  notifAfter.rows[0].n > notifBefore.rows[0].n
    ? ok('a notification is created after sending (REQ-11.6)')
    : bad('a notification is created after sending');

  // REQ-11.3: save as a Gmail draft, sending nothing.
  const sentBefore = (await sentMail()).sent.length;
  r = await api('POST', '/emails/save-draft', {
    token: user.token,
    body: { to: 'hr@acme.com', subject: 'Draft only', body: 'Not sent yet.' },
  });
  is('save-draft returns 201', r.status, 201);
  const mail = await sentMail();
  is('a draft was created', mail.drafts.length, 1);
  is('saving a draft sends nothing', mail.sent.length, sentBefore);

  // REQ-11.3: send as a reply, threaded.
  await control({
    reset: true,
    messages: [{ id: 'reply-src', from: 'hr@acme.com', subject: 'Interview invitation', textOnly: true, text: 'Can you attend Monday?' }],
  });
  await db.query('DELETE FROM emails WHERE user_id = $1', [user.userId]);
  await api('POST', '/emails/sync', { token: user.token, body: {} });

  const { rows: srcRows } = await db.query(
    "SELECT email_id, thread_id FROM emails WHERE user_id = $1 AND gmail_message_id = 'reply-src'",
    [user.userId]
  );
  const srcId = srcRows[0]?.email_id;

  if (!srcId) {
    bad('the source email for the reply was synced');
  } else {
    r = await api('POST', '/emails/send', {
      token: user.token,
      body: { reply_to_email_id: srcId, body: 'Monday works for me.' },
    });
    is('a reply sends without an explicit recipient', r.status, 200);
    is('the reply goes back to the original sender', r.data?.to, 'hr@acme.com');
    r.data?.subject?.startsWith('Re:')
      ? ok('the reply subject is prefixed with Re:')
      : bad('the reply subject is prefixed with Re:', r.data?.subject);

    const replyMail = await sentMail();
    const replyRaw = replyMail.sent[replyMail.sent.length - 1]?.raw_decoded || '';
    replyRaw.includes('In-Reply-To: <msg-reply-src@mail.acme.com>')
      ? ok('In-Reply-To is set, so the reply threads correctly')
      : bad('In-Reply-To is set', replyRaw.slice(0, 200));
    replyRaw.includes('References:')
      ? ok('References is set')
      : bad('References is set');
  }

  // REQ-11.1: an AI draft. Returns text, sends nothing.
  const sentBeforeDraft = (await sentMail()).sent.length;

  if (llmAvailable) {
    await scriptLlm(
      JSON.stringify({
        subject: 'Checking in on my application',
        body: 'Hello,\n\nI wanted to ask where my application stands.\n\nBest,\n[YOUR NAME]',
      })
    );
  }

  r = await api('POST', '/emails/draft', {
    token: user.token,
    body: { preset: 'ask_for_update', company: 'Acme Corp' },
  });
  if (r.status === 200) {
    ok('an AI draft is generated (REQ-11.1)');
    r.data?.body ? ok('the draft has a body') : bad('the draft has a body');
    r.data?.subject ? ok('the draft has a subject line') : bad('the draft has a subject line');
    is('generating a draft sends nothing', (await sentMail()).sent.length, sentBeforeDraft);
    is('the response says it was not sent', r.data?.sent, false);
  } else {
    bad('an AI draft is generated', `${r.status} ${r.data?.message}`);
  }

  // SRS 4.11.2 exception flow: a model reply that is not in the expected
  // structure must be refused, not half-parsed and sent to a recruiter.
  if (llmAvailable) {
    await scriptLlm('I am sorry, I cannot help with that request.');
    r = await api('POST', '/emails/draft', {
      token: user.token,
      body: { preset: 'follow_up', company: 'Acme Corp' },
    });
    is('a malformed AI reply is rejected as 422', r.status, 422);
    r.data?.message?.toLowerCase().includes('unexpected format')
      ? ok('the message asks the user to try again')
      : bad('the message asks the user to try again', r.data?.message);
    is('nothing was sent after a malformed draft', (await sentMail()).sent.length, sentBeforeDraft);

    // Restore a usable reply for anything that follows.
    await scriptLlm(JSON.stringify({ subject: 'Hello', body: 'Body.\n\nBest,\n[YOUR NAME]' }));
  } else {
    skip('malformed AI reply handling', 'fake OpenRouter not running');
  }

  r = await api('POST', '/emails/draft', {
    token: user.token,
    body: { preset: 'not_a_preset' },
  });
  is('an unknown preset is rejected', r.status, 400);
}

// ── Application kit with PDF attachments (REQ-11.4) ─────────────────────

async function testApplicationKit(user) {
  console.log('\n── Application kit (REQ-11.4) ──');

  if (!gmailAvailable || !llmAvailable) {
    skip('application kit', 'needs both the fake Gmail and the fake OpenRouter');
    return;
  }

  // Needs a processed resume and a matched job, same preconditions as the
  // Application Studio.
  const { rows: resumeRows } = await db.query(
    `INSERT INTO resumes (user_id, original_name, file_path, status,
                          raw_text, extracted_skills, is_active, uploaded_at)
     VALUES ($1,'kit.pdf','uploads/kit_stored.pdf','processed',$2,$3,true,NOW())
     RETURNING resume_id`,
    [
      user.userId,
      'Abdul Wajid. Built REST endpoints in Express and shipped PostgreSQL schemas. '
        + 'Software Engineer, Acme Labs, 2023 to 2024. BS Computer Science, SZABIST, 2022 to 2026.',
      JSON.stringify(['Node.js', 'Express', 'PostgreSQL']),
    ]
  );
  const resumeId = resumeRows[0].resume_id;

  const jobUrl = `https://example.com/link-test-kit-${Date.now()}`;
  const { rows: jobRows } = await db.query(
    `INSERT INTO jobs (title, company, description, job_url, source, fetched_at)
     VALUES ('Backend Developer','Kit Corp','We need Node.js and PostgreSQL.',$1,'sample',NOW())
     RETURNING job_id`,
    [jobUrl]
  );
  const jobId = jobRows[0].job_id;

  await db.query(
    `INSERT INTO job_matches (user_id, resume_id, job_id, match_score, skill_overlap,
                              tfidf_score, matched_skills, missing_skills, matched_at)
     VALUES ($1,$2,$3,70,70,30,$4,$5,NOW())
     ON CONFLICT (user_id, resume_id, job_id) DO NOTHING`,
    [user.userId, resumeId, jobId, JSON.stringify(['Node.js']), JSON.stringify(['Docker'])]
  );

  // Give the user contact details, so the resume PDF has an ATS header.
  await db.query(
    'UPDATE users SET phone = $1, location = $2 WHERE user_id = $3',
    ['+92 300 1234567', 'Karachi, Pakistan', user.userId]
  );

  // The kit makes TWO model calls: a cover letter (prose) then a tailored
  // resume (JSON). Script both, in order.
  const tailoredJson = JSON.stringify({
    summary: 'Backend developer with Node.js and PostgreSQL experience.',
    skills: ['Node.js', 'Express', 'PostgreSQL'],
    experience: [
      {
        role: 'Software Engineer',
        company: 'Acme Labs',
        period: '2023 to 2024',
        bullets: ['Built REST endpoints in Express.'],
      },
    ],
    education: [
      { qualification: 'BS Computer Science', institution: 'SZABIST', period: '2022 to 2026' },
    ],
    keywords_added: ['backend API development'],
  });

  await fetch(`${FAKE_OPENROUTER}/__control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      script: [
        { status: 200, text: 'Dear Hiring Manager,\n\nI am writing about the Backend Developer role.\n\nSincerely,\n[YOUR NAME]' },
        { status: 200, text: tailoredJson },
      ],
    }),
  });

  const sentBefore = (await sentMail()).sent.length;

  let r = await api('POST', '/emails/application-kit', {
    token: user.token,
    body: { job_id: jobId },
  });

  if (r.status !== 200) {
    bad('the kit is generated', `${r.status} ${r.data?.message}`);
    return;
  }
  ok('the kit is generated');

  r.data.cover_letter_text?.length > 40
    ? ok('a cover letter was produced')
    : bad('a cover letter was produced', String(r.data.cover_letter_text).slice(0, 60));
  r.data.tailored_resume_text?.includes('SUMMARY')
    ? ok('a tailored resume was produced')
    : bad('a tailored resume was produced', String(r.data.tailored_resume_text).slice(0, 60));
  is('two attachments are listed', (r.data.attachments || []).length, 2);
  (r.data.attachments || []).every((a) => a.filename.endsWith('.pdf'))
    ? ok('both attachments are PDFs')
    : bad('both attachments are PDFs', JSON.stringify(r.data.attachments));
  (r.data.attachments || []).every((a) => a.size_bytes > 500)
    ? ok('both PDFs have real content')
    : bad('both PDFs have real content', JSON.stringify(r.data.attachments));
  (r.data.attachments || []).some((a) => /cover/i.test(a.filename)) &&
  (r.data.attachments || []).some((a) => /resume/i.test(a.filename))
    ? ok('the filenames say which document is which')
    : bad('the filenames say which document is which', JSON.stringify(r.data.attachments));

  // SRS 4.11.2 alternate flow: cancelling at the preview sends nothing.
  is('previewing the kit sends nothing', (await sentMail()).sent.length, sentBefore);
  is('the preview says it was not sent', r.data.sent, false);

  // The raw PDF bytes must not be handed to the browser.
  r.data._attachments === undefined
    ? ok('PDF bytes are not returned to the client')
    : bad('PDF bytes are not returned to the client', 'the response carries the base64 content');

  // The contact block the ATS needs.
  r.data.tailored_resume_text?.split('\n')[0]?.includes('mailA') ||
  r.data.tailored_resume_text?.includes('@example.com')
    ? ok('the resume carries the contact block')
    : bad('the resume carries the contact block', String(r.data.tailored_resume_text).slice(0, 80));
  !r.data.tailored_resume_text?.toUpperCase().includes('KEYWORDS')
    ? ok('added keywords are not written into the resume PDF')
    : bad('added keywords are not written into the resume PDF');

  // Now send it. The server regenerates, so script both replies again.
  await fetch(`${FAKE_OPENROUTER}/__control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      script: [
        { status: 200, text: 'Dear Hiring Manager,\n\nPlease find my application attached.\n\nSincerely,\n[YOUR NAME]' },
        { status: 200, text: tailoredJson },
      ],
    }),
  });

  r = await api('POST', '/emails/application-kit/send', {
    token: user.token,
    body: { job_id: jobId, to: 'hiring@kitcorp.com', body: 'Please find my application attached.' },
  });

  if (r.status !== 200) {
    bad('the kit sends', `${r.status} ${r.data?.message}`);
  } else {
    ok('the kit sends');
    is('it went to the right recipient', r.data.to, 'hiring@kitcorp.com');
    is('two files were attached', (r.data.attachments || []).length, 2);

    const mail = await sentMail();
    const raw = mail.sent[mail.sent.length - 1]?.raw_decoded || '';
    raw.includes('multipart/mixed')
      ? ok('the sent message is multipart/mixed')
      : bad('the sent message is multipart/mixed');
    (raw.match(/Content-Type: application\/pdf/g) || []).length === 2
      ? ok('two PDF parts are in the sent message')
      : bad('two PDF parts are in the sent message', `${(raw.match(/application\/pdf/g) || []).length} found`);
    raw.includes('JVBERi0')
      ? ok('the attachment payload is a real PDF (base64 %PDF- header)')
      : bad('the attachment payload is a real PDF');

    // SRS 4.11.2 step 3: saved in History with status "sent".
    const { rows: kitRows } = await db.query(
      `SELECT proposal_type, status FROM proposals
        WHERE user_id = $1 AND proposal_type = 'application_kit'
        ORDER BY proposal_id DESC LIMIT 1`,
      [user.userId]
    );
    kitRows[0] ? ok('the kit is saved in Application Studio history') : bad('the kit is saved in history');
    is('saved with status sent', kitRows[0]?.status, 'sent');
    is('the response reports the history row', r.data.history_saved, true);
  }

  // REQ-11.5 applies to the kit too.
  r = await api('POST', '/emails/application-kit/send', {
    token: user.token,
    body: { job_id: jobId, to: 'not-an-email', body: 'x' },
  });
  is('an invalid recipient is rejected before generating', r.status, 400);

  // An unmatched job must be refused (BR-3), as in the Studio.
  const { rows: unmatched } = await db.query(
    `INSERT INTO jobs (title, company, description, job_url, source, fetched_at)
     VALUES ('Unmatched','Nowhere','x',$1,'sample',NOW()) RETURNING job_id`,
    [`https://example.com/link-test-unmatched-${Date.now()}`]
  );
  r = await api('POST', '/emails/application-kit', {
    token: user.token,
    body: { job_id: unmatched[0].job_id },
  });
  is('an unmatched job is refused (BR-3)', r.status, 409);

  await db.query('DELETE FROM resumes WHERE resume_id = $1', [resumeId]);
}

// ── Not connected, and ownership ────────────────────────────────────────

async function testGuards(connectedUser, strangerUser) {
  console.log('\n── Guards: not connected, and ownership (BR-1) ──');

  // A user with no Gmail connection must get a clear 409, not a crash.
  for (const [method, path, body] of [
    ['POST', '/emails/sync', {}],
    ['POST', '/emails/send', { to: 'a@b.com', subject: 's', body: 'b' }],
    ['POST', '/emails/save-draft', { to: 'a@b.com', subject: 's', body: 'b' }],
  ]) {
    const r = await api(method, path, { token: strangerUser.token, body });
    r.status === 409
      ? ok(`${path} without Gmail connected returns 409`)
      : bad(`${path} without Gmail connected returns 409`, `got ${r.status} ${r.data?.message}`);
  }

  let r = await api('GET', '/emails/status', { token: strangerUser.token });
  is('status works even when not connected', r.status, 200);
  is('status says not connected', r.data?.gmail?.connected, false);

  r = await api('DELETE', '/emails/connection', { token: strangerUser.token });
  is('disconnecting when not connected is 409', r.status, 409);

  // BR-1: a stranger must not read another user's mail.
  const { rows } = await db.query(
    'SELECT email_id FROM emails WHERE user_id = $1 LIMIT 1',
    [connectedUser.userId]
  );
  const victimEmailId = rows[0]?.email_id;

  if (victimEmailId) {
    r = await api('GET', `/emails/${victimEmailId}`, { token: strangerUser.token });
    is("another user cannot read someone's email", r.status, 404);

    r = await api('GET', `/emails/${victimEmailId}`, { token: connectedUser.token });
    is('the owner can read their own email', r.status, 200);
  } else {
    bad('a victim email exists for the ownership test');
  }

  r = await api('GET', '/emails', { token: strangerUser.token });
  is("a stranger's list is empty", (r.data.items || []).length, 0);

  // A stranger's reply attempt must not reach another user's email.
  if (victimEmailId) {
    r = await api('POST', '/emails/send', {
      token: strangerUser.token,
      body: { reply_to_email_id: victimEmailId, body: 'hijack attempt' },
    });
    r.status >= 400
      ? ok("another user cannot reply to someone else's email")
      : bad("another user cannot reply to someone else's email", `got ${r.status}`);
  }
}

// ── Auth and routing ────────────────────────────────────────────────────

async function testAuthAndRouting(user) {
  console.log('\n── Authentication and routing ──');

  const guarded = [
    ['GET', '/emails/status'],
    ['GET', '/emails/oauth/start'],
    ['DELETE', '/emails/connection'],
    ['POST', '/emails/sync'],
    ['GET', '/emails'],
    ['GET', '/emails/1'],
    ['DELETE', '/emails/synced'],
    ['POST', '/emails/draft'],
    ['POST', '/emails/save-draft'],
    ['POST', '/emails/send'],
    ['POST', '/emails/application-kit'],
    ['POST', '/emails/application-kit/send'],
  ];

  let allProtected = true;
  for (const [method, p] of guarded) {
    const sendBody = method !== 'GET' && method !== 'DELETE';
    const r = await api(method, p, sendBody ? { body: { x: 1 } } : {});
    if (r.status !== 401) {
      allProtected = false;
      bad(`${method} ${p} requires a token`, `got ${r.status}`);
    }
  }
  if (allProtected) ok(`all ${guarded.length} private email routes require a JWT (SRS 5.3)`);

  // '/synced' must not be matched as an id by '/:id'.
  const r = await api('DELETE', '/emails/synced', { token: user.token });
  r.status === 200
    ? ok("'/synced' is not swallowed by '/:id'")
    : bad("'/synced' is not swallowed by '/:id'", `${r.status} ${r.data?.message}`);

  const bogus = await api('GET', '/emails/not-a-number', { token: user.token });
  bogus.status === 400 || bogus.status === 404
    ? ok('a non-numeric email id is rejected cleanly', `${bogus.status}`)
    : bad('a non-numeric email id is rejected cleanly', `${bogus.status}`);
}

// ── MIME assembly, tested directly ──────────────────────────────────────

function testMime() {
  console.log('\n── MIME assembly ──');

  const { buildRawMessage, extractBody, bareAddress } = gmailService._internals;

  const decode = (b64) =>
    Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

  const simple = decode(
    buildRawMessage({ to: 'a@b.com', from: 'me@x.com', subject: 'Hello', body: 'Line one\nLine two' })
  );
  simple.includes('To: a@b.com') ? ok('To header') : bad('To header');
  !simple.includes('multipart') ? ok('no multipart when there are no attachments') : bad('no multipart without attachments');

  // Non-ASCII subjects must survive. An unencoded en dash arrives mangled.
  const unicode = decode(
    buildRawMessage({ to: 'a@b.com', subject: 'Café — résumé', body: 'x' })
  );
  unicode.includes('=?UTF-8?B?')
    ? ok('a non-ASCII subject is base64 MIME-encoded')
    : bad('a non-ASCII subject is encoded', unicode.slice(0, 120));

  const withAtt = decode(
    buildRawMessage({
      to: 'a@b.com',
      subject: 'Application',
      body: 'See attached.',
      attachments: [
        { filename: 'letter.pdf', mimeType: 'application/pdf', content: Buffer.from('%PDF-1.4 fake letter') },
        { filename: 'resume.pdf', mimeType: 'application/pdf', content: Buffer.from('%PDF-1.4 fake resume') },
      ],
    })
  );
  withAtt.includes('multipart/mixed') ? ok('attachments produce multipart/mixed') : bad('attachments produce multipart/mixed');
  withAtt.includes('filename="letter.pdf"') && withAtt.includes('filename="resume.pdf"')
    ? ok('both attachment filenames are present')
    : bad('both attachment filenames are present');
  (withAtt.match(/Content-Disposition: attachment/g) || []).length === 2
    ? ok('exactly two attachment parts')
    : bad('exactly two attachment parts');

  const boundary = (withAtt.match(/boundary="([^"]+)"/) || [])[1];
  boundary && withAtt.trimEnd().endsWith(`--${boundary}--`)
    ? ok('the multipart body is closed with the final boundary')
    : bad('the multipart body is closed with the final boundary');

  // Two messages must not reuse a boundary, or a mail client can mis-split them.
  const b1 = (decode(buildRawMessage({ to: 'a@b.com', subject: 's', body: 'x', attachments: [{ filename: 'f.pdf', content: Buffer.from('a') }] })).match(/boundary="([^"]+)"/) || [])[1];
  const b2 = (decode(buildRawMessage({ to: 'a@b.com', subject: 's', body: 'x', attachments: [{ filename: 'f.pdf', content: Buffer.from('a') }] })).match(/boundary="([^"]+)"/) || [])[1];
  b1 !== b2 ? ok('each message gets a unique MIME boundary') : bad('each message gets a unique MIME boundary');

  is('bareAddress strips a display name', bareAddress('Acme HR <hr@acme.com>'), 'hr@acme.com');
  is('bareAddress passes a plain address through', bareAddress('hr@acme.com'), 'hr@acme.com');
  is('bareAddress lower-cases', bareAddress('HR@Acme.COM'), 'hr@acme.com');
  is('bareAddress tolerates empty', bareAddress(''), '');

  is('extractBody tolerates a null payload', extractBody(null), '');
  is('extractBody tolerates an empty payload', extractBody({}), '');
}

// ── Cleanup ─────────────────────────────────────────────────────────────

async function cleanup() {
  try {
    if (createdEmails.length > 0) {
      await db.query('DELETE FROM users WHERE email = ANY($1)', [createdEmails]);
      await db.query('DELETE FROM email_otps WHERE email = ANY($1)', [createdEmails]);
    }
    await db.query("DELETE FROM jobs WHERE job_url LIKE 'https://example.com/link-test%'");
    console.log('\n  Cleaned up test users and fixtures.');
  } catch (err) {
    console.log(`\n  Cleanup warning: ${err.message}`);
  }
}

async function run() {
  console.log('='.repeat(68));
  console.log('  Meridian — Communication Hub tests (Module 7)');
  console.log('='.repeat(68));

  try {
    await fetch(`${BASE}/health`);
  } catch {
    console.error(`\n  Cannot reach ${BASE}. Start the backend: npm run dev\n`);
    await db.pool.end();
    process.exit(1);
  }

  try {
    const res = await fetch(`${FAKE_GMAIL}/__sent`);
    gmailAvailable = res.ok;
  } catch {
    gmailAvailable = false;
  }
  try {
    const res = await fetch(`${FAKE_OPENROUTER}/__seen`);
    llmAvailable = res.ok;
  } catch {
    llmAvailable = false;
  }

  console.log(
    gmailAvailable
      ? `  Fake Gmail:      ${FAKE_GMAIL}`
      : '  Fake Gmail:      not running — sync and send tests will be skipped\n' +
        '                   start it with: node scripts/fake_gmail.js 8898\n' +
        '                   and set GMAIL_API_BASE_URL in Backend/.env'
  );
  console.log(
    llmAvailable
      ? `  Fake OpenRouter: ${FAKE_OPENROUTER}`
      : '  Fake OpenRouter: not running — AI draft structure tests will be skipped'
  );

  try {
    const userA = await makeUser('mailA');
    const userB = await makeUser('mailB');
    console.log(`  Test users: #${userA.userId} #${userB.userId}\n`);

    testCrypto();
    await testStorage(userA);
    await testOAuthState(userA);
    await testCallbackRoute();
    testMime();
    await testSync(userA);
    await testPartialFailure(userA);
    await testListing(userA);
    await testSendingAndDrafting(userA);
    await testApplicationKit(userA);
    await testGuards(userA, userB);
    await testAuthAndRouting(userA);
  } catch (err) {
    bad('test run', err.message);
    console.error(err);
  } finally {
    await cleanup();
  }

  console.log('\n' + '='.repeat(68));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(68) + '\n');

  await db.pool.end();
  process.exit(failed > 0 ? 1 : 0);
}

run();
