/**
 * End-to-end tests for Module 8: WhatsApp job lead ingestion.
 *
 *   node scripts/test_whatsapp_flows.js
 *
 * Start these first:
 *   cd Backend                 && npm run dev
 *   cd freelance-assistant-ai  && python main.py
 *   node scripts/fake_openrouter.py 8899   (optional, for extraction)
 *
 * WHY THERE IS NO FAKE WHATSAPP
 *
 * Unlike Gmail, WhatsApp is not reached over HTTP — whatsapp-web.js drives a
 * real Chrome against web.whatsapp.com and needs a phone to scan a QR code.
 * There is nothing to point at a stand-in server.
 *
 * So the module was built with that in mind: everything that can be wrong
 * lives in leadIngestService, behind a plain `ingestMessage(text, channel)`
 * call, and the session service does nothing but call it. These tests drive
 * that pipeline through the real HTTP route with real messages, writing to the
 * real tables. What stays untested by machine is the browser session itself —
 * the QR scan and the event wiring — and that is stated honestly in
 * CHANGELOG_FIXES.md rather than papered over.
 *
 * The read-only guarantee (REQ-12.7) IS tested, directly against the
 * enforcement function.
 */

require('dotenv').config();
const db = require('../config/db');
const whatsappSessionService = require('../services/whatsappSessionService');
const leadIngestService = require('../services/leadIngestService');
const whatsappLeadRepository = require('../repositories/whatsappLeadRepository');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const FAKE_OPENROUTER = 'http://127.0.0.1:8899';
const PASSWORD = 'TestPassword123';
const TEST_CHANNEL = 'manual@test';

let passed = 0;
let failed = 0;
let skipped = 0;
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
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

/** Script the fake model's reply for the next extraction. */
async function scriptLlm(obj) {
  if (!llmAvailable) return false;
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  const res = await fetch(`${FAKE_OPENROUTER}/__control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ script: [{ status: 200, text }] }),
  });
  return res.ok;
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
  if (!r.data?.token) throw new Error(`could not verify ${labelText}`);
  return { email, token: r.data.token, userId: r.data.user.user_id };
}

const ingest = (user, text, channelName) =>
  api('POST', '/whatsapp/ingest-test', { token: user.token, body: { text, channel_name: channelName } });

// ── REQ-12.7: read-only, enforced not promised ──────────────────────────

function testReadOnly() {
  console.log('\n── Read-only enforcement (REQ-12.7) ──');

  // A stand-in for the whatsapp-web.js client, carrying the same methods.
  const fakeClient = {};
  let anythingSent = false;
  for (const m of whatsappSessionService.SENDING_METHODS) {
    fakeClient[m] = async () => {
      anythingSent = true;
      return 'SENT';
    };
  }
  fakeClient.getChats = async () => [];

  whatsappSessionService._enforceReadOnly(fakeClient);

  let blocked = 0;
  const notBlocked = [];
  for (const m of whatsappSessionService.SENDING_METHODS) {
    try {
      // eslint-disable-next-line no-await-in-loop
      fakeClient[m]('923001234567@c.us', 'hello').then(
        () => notBlocked.push(m),
        (err) => {
          if (err.code === 'WHATSAPP_READ_ONLY') blocked += 1;
          else notBlocked.push(`${m} (wrong error)`);
        }
      );
    } catch {
      blocked += 1;
    }
  }

  // The promises above settle on the microtask queue, so give them a tick.
  return new Promise((resolve) => {
    setTimeout(() => {
      is('nothing was actually sent', anythingSent, false);
      blocked === whatsappSessionService.SENDING_METHODS.length
        ? ok(`all ${blocked} sending methods are disabled`)
        : bad('all sending methods are disabled', `not blocked: ${notBlocked.join(', ')}`);

      whatsappSessionService.SENDING_METHODS.includes('sendMessage')
        ? ok('sendMessage is on the blocked list')
        : bad('sendMessage is on the blocked list');

      // A read-only method must still work, or the guard is too broad.
      fakeClient.getChats().then(
        () => ok('reading methods still work'),
        () => bad('reading methods still work', 'getChats was blocked too')
      );

      setTimeout(resolve, 20);
    }, 30);
  });
}

// ── REQ-12.4: duplicates ────────────────────────────────────────────────

async function testDeduplication(user) {
  console.log('\n── Duplicate handling (REQ-12.4) ──');

  const message =
    'Urgent hiring: React developer needed for a 3 month contract. '
    + 'Remote work. Send CV to hiring@acmetech.pk or WhatsApp 0300-1234567. Budget 90k per month.';

  if (llmAvailable) {
    await scriptLlm({
      is_job_post: true, title: 'React Developer', company: 'AcmeTech',
      location: 'Remote', contact_email: 'hiring@acmetech.pk',
      contact_phone: '0300-1234567', budget: '90k per month',
      skills: ['React'], reason: 'offers a contract role',
    });
  }

  let r = await ingest(user, message, 'JS Jobs Pakistan');
  is('a new message is accepted', r.status, 200);
  const firstOutcome = r.data?.outcome;
  ['lead', 'pending'].includes(firstOutcome)
    ? ok('the first message is processed', firstOutcome)
    : bad('the first message is processed', firstOutcome);

  // Exactly the same text again.
  r = await ingest(user, message, 'JS Jobs Pakistan');
  is('an identical repost is a duplicate', r.data?.outcome, 'duplicate');
  is('a duplicate stores nothing', r.data?.stored, false);

  // The realistic case: a forward that changes whitespace and case. Hashing
  // raw bytes would miss this and the list would fill with the same job.
  r = await ingest(user, `  URGENT HIRING:   React developer needed for a 3 MONTH contract.
       Remote work. Send CV to hiring@acmetech.pk or WhatsApp 0300-1234567. Budget 90k per month.  `,
    'Another Group');
  is('a reformatted forward is still a duplicate', r.data?.outcome, 'duplicate');

  // A genuinely different post must NOT collide.
  if (llmAvailable) {
    await scriptLlm({
      is_job_post: true, title: 'Laravel Developer', company: 'Beta',
      location: 'Karachi', contact_email: '', contact_phone: '0321-9876543',
      budget: '', skills: ['Laravel'], reason: 'offers a role',
    });
  }
  r = await ingest(user, 'Hiring Laravel developer in Karachi, 2 years experience required. Contact 0321-9876543 to apply.', 'PHP Jobs');
  r.data?.outcome !== 'duplicate'
    ? ok('a different post is not treated as a duplicate', r.data?.outcome)
    : bad('a different post is not treated as a duplicate');

  // The hash function itself.
  const h = whatsappLeadRepository.hashMessage;
  is('hashing ignores case', h('Need a React DEV'), h('need a react dev'));
  is('hashing ignores whitespace runs', h('Need   a  React dev'), h('Need a React dev'));
  is('hashing ignores zero-width characters', h('Need​ a React dev'), h('Need a React dev'));
  h('Need a React dev') !== h('Need a Vue dev')
    ? ok('different text hashes differently')
    : bad('different text hashes differently');
  is('the hash is a sha256 hex digest', h('x').length, 64);
}

// ── The pre-filter, which runs before any model request ─────────────────

async function testPreFilter(user) {
  console.log('\n── Pre-filter: chatter never reaches the model ──');

  const chatter = [
    ['a greeting', 'Assalam o alaikum everyone'],
    ['a thank you', 'thanks bro'],
    ['a reaction', 'nice 👍'],
    ['a short question', 'any update?'],
    ['a one word reply', 'done'],
  ];

  for (const [name, text] of chatter) {
    const r = await ingest(user, `${text} ${Date.now()}${Math.random()}`, 'Chat Group');
    r.data?.outcome === 'filtered'
      ? ok(`${name} is filtered out`)
      : bad(`${name} is filtered out`, r.data?.outcome);
  }

  // Long but with no job vocabulary at all.
  const r = await ingest(
    user,
    `Walking through the park today the weather was lovely and quiet ${Date.now()}, `
      + 'the trees had changed colour and somebody was playing music by the lake.',
    'Chat Group'
  );
  is('a long non-job message is filtered', r.data?.outcome, 'filtered');
  r.data?.reason?.includes('keyword')
    ? ok('the reason names the missing keyword')
    : bad('the reason names the missing keyword', r.data?.reason);

  // The filter function directly.
  const f = leadIngestService.looksLikeJobPost;
  is('an empty message does not pass', f('').pass, false);
  is('a short message does not pass', f('hiring').pass, false);
  f('We are hiring a backend developer, send your CV to us today please').pass
    ? ok('a real post passes the filter')
    : bad('a real post passes the filter');
  f('Looking for a graphic designer for a short project, DM me the portfolio').pass
    ? ok('an informal post passes the filter')
    : bad('an informal post passes the filter');
}

// ── REQ-12.5: extraction and the pattern backup ─────────────────────────

async function testExtraction(user) {
  console.log('\n── Extraction and the pattern backup (REQ-12.5) ──');

  if (!llmAvailable) {
    skip('extraction', 'fake OpenRouter not running');
    return null;
  }

  // 1. A clean extraction.
  await scriptLlm({
    is_job_post: true, title: 'Node.js Backend Developer', company: 'Tech Solutions',
    location: 'Lahore', contact_email: 'jobs@techsol.pk', contact_phone: '0333-5551234',
    budget: '120k', skills: ['Node.js', 'PostgreSQL', 'Express'],
    reason: 'offers a full time role',
  });

  const unique = Date.now();
  let r = await ingest(
    user,
    `We are hiring a Node.js backend developer at Tech Solutions Lahore. ${unique} `
      + 'Must know PostgreSQL and Express. Salary 120k. Email jobs@techsol.pk or call 0333-5551234.',
    'Dev Jobs LHR'
  );

  is('a job post becomes a lead', r.data?.outcome, 'lead');
  const leadId = r.data?.id;
  is('the title is extracted', r.data?.lead?.title, 'Node.js Backend Developer');
  is('the company is extracted', r.data?.lead?.company, 'Tech Solutions');
  is('the email is extracted', r.data?.lead?.contact_email, 'jobs@techsol.pk');
  is('the phone is extracted', r.data?.lead?.contact_phone, '0333-5551234');
  r.data?.job_id ? ok('the lead was promoted to a job row', `job ${r.data.job_id}`) : bad('the lead was promoted to a job row');

  const stored = await whatsappLeadRepository.findOne(leadId);
  is('is_extracted is set', stored?.is_extracted, true);
  is('the location is stored', stored?.location, 'Lahore');
  is('the budget is stored', stored?.budget, '120k');
  JSON.parse(stored?.skills || '[]').length === 3
    ? ok('skills are stored as JSON')
    : bad('skills are stored as JSON', stored?.skills);

  // The promoted job must be labelled and must not look like a clickable listing.
  const { rows: jobRows } = await db.query('SELECT source, job_url FROM jobs WHERE job_id = $1', [r.data.job_id]);
  is("the promoted job is labelled source 'whatsapp'", jobRows[0]?.source, 'whatsapp');
  jobRows[0]?.job_url?.startsWith('whatsapp://lead/')
    ? ok('the job URL is a non-navigable internal reference, not a fake link')
    : bad('the job URL is a non-navigable internal reference', jobRows[0]?.job_url);

  // 2. THE BACKUP. The model returns a phone with a changed digit — which is
  //    worse than returning none, because it still looks valid. The pattern
  //    match from the raw text must win.
  await scriptLlm({
    is_job_post: true, title: 'PHP Developer', company: 'X',
    location: '', contact_email: 'wrong@notinmessage.com',
    contact_phone: '0300-9999999', budget: '', skills: [],
    reason: 'role offered',
  });

  r = await ingest(
    user,
    `Hiring PHP developer urgently ${unique + 1}. Send your CV to real@company.pk or WhatsApp 0345-1112223 today.`,
    'PHP Group'
  );
  is('a wrong phone is replaced by the one in the message', r.data?.lead?.contact_phone, '0345-1112223');
  is('an invented email is replaced by the one in the message', r.data?.lead?.contact_email, 'real@company.pk');

  // 3. The model omits the contact entirely; the backup fills it.
  await scriptLlm({
    is_job_post: true, title: 'QA Engineer', company: '',
    location: '', contact_email: '', contact_phone: '', budget: '', skills: [],
    reason: 'role offered',
  });
  r = await ingest(
    user,
    `QA engineer required for testing project ${unique + 2}. Interested candidates whatsapp 0311-4445556.`,
    'QA Jobs'
  );
  is('a missing phone is supplied by the pattern backup', r.data?.lead?.contact_phone, '0311-4445556');
  r.data?.contact_from_pattern
    ? ok('the response reports that the backup did the work')
    : bad('the response reports that the backup did the work');

  // 4. SRS 4.12.2 alternate flow: not a job post.
  await scriptLlm({
    is_job_post: false, title: '', company: '', location: '',
    contact_email: '', contact_phone: '', budget: '', skills: [],
    reason: 'the sender is looking for work, not offering it',
  });
  r = await ingest(
    user,
    `I am a MERN stack developer with 2 years experience looking for a remote job ${unique + 3}, `
      + 'please DM me if you have any opening, my portfolio is ready.',
    'Dev Jobs LHR'
  );
  is('someone seeking work is not a job post', r.data?.outcome, 'not_a_job');
  r.data?.reason?.includes('looking for work')
    ? ok('the reason is recorded')
    : bad('the reason is recorded', r.data?.reason);

  const { rows: notJob } = await db.query(
    'SELECT title, job_id FROM whatsapp_jobs WHERE id = $1',
    [r.data.id]
  );
  is('a non-job post gets no title', notJob[0]?.title, null);
  is('a non-job post is not promoted to a job', notJob[0]?.job_id, null);

  // 5. A malformed model reply leaves the message for a retry.
  await scriptLlm('I cannot process this request.');
  r = await ingest(
    user,
    `Hiring a Python developer for a data project ${unique + 4}, salary negotiable, send CV to hr@data.pk`,
    'Data Jobs'
  );
  is('a malformed reply leaves the message pending', r.data?.outcome, 'pending');
  const { rows: pendingRows } = await db.query(
    'SELECT is_extracted FROM whatsapp_jobs WHERE id = $1',
    [r.data.id]
  );
  is('a pending message is NOT marked processed', pendingRows[0]?.is_extracted, false);

  // And the retry picks it up once the model behaves.
  await scriptLlm({
    is_job_post: true, title: 'Python Developer', company: 'Data Co',
    location: '', contact_email: 'hr@data.pk', contact_phone: '',
    budget: 'negotiable', skills: ['Python'], reason: 'role offered',
  });
  const retry = await api('POST', '/whatsapp/leads/retry', { token: user.token, body: { limit: 5 } });
  is('retry runs', retry.status, 200);
  retry.data?.leads >= 1
    ? ok('a pending message becomes a lead on retry', `${retry.data.leads} recovered`)
    : bad('a pending message becomes a lead on retry', JSON.stringify(retry.data));

  return leadId;
}

// ── REQ-12.6: listing and matching ──────────────────────────────────────

async function testListingAndMatching(user) {
  console.log('\n── Listing and matching (REQ-12.6) ──');

  let r = await api('GET', '/whatsapp/leads', { token: user.token });
  is('the leads list returns 200', r.status, 200);
  const items = r.data?.items || [];
  items.length > 0 ? ok('leads are listed', `${items.length} leads`) : bad('leads are listed');

  items.every((i) => i.title)
    ? ok('only extracted job posts are listed')
    : bad('only extracted job posts are listed', 'a lead with no title leaked in');

  r.data?.stats
    ? ok('stats are reported', `${r.data.stats.messages_seen} seen, ${r.data.stats.leads} leads`)
    : bad('stats are reported');

  // Chatter filtered earlier must not appear as a lead.
  const chatterLeaked = items.some((i) => /thanks bro|any update/i.test(i.raw_preview || ''));
  !chatterLeaked ? ok('filtered chatter never appears as a lead') : bad('filtered chatter never appears as a lead');

  r = await api('GET', '/whatsapp/leads?search=Node', { token: user.token });
  (r.data?.items || []).length > 0
    ? ok('search by title works')
    : bad('search by title works', `${r.data?.items?.length} results`);

  r = await api('GET', '/whatsapp/leads?search=ZZZNothingHere', { token: user.token });
  is('a search with no hits returns empty', (r.data?.items || []).length, 0);

  // Match one lead against the active resume.
  const withJob = items.find((i) => i.job_id);
  if (!withJob) {
    bad('a lead with a job row exists to match');
    return;
  }

  // Matching needs a processed active resume.
  const { rows: resumeRows } = await db.query(
    `INSERT INTO resumes (user_id, original_name, file_path, status, raw_text, extracted_skills, is_active, uploaded_at)
     VALUES ($1,'wa.pdf','uploads/wa.pdf','processed',$2,$3,true,NOW())
     RETURNING resume_id`,
    [
      user.userId,
      'Backend developer. Built REST APIs with Node.js, Express and PostgreSQL.',
      JSON.stringify(['Node.js', 'Express', 'PostgreSQL']),
    ]
  );

  r = await api('POST', `/whatsapp/leads/${withJob.id}/match`, { token: user.token });
  if (r.status !== 200) {
    bad('matching a lead works', `${r.status} ${r.data?.message}`);
  } else {
    ok('matching a lead works');
    const { rows: matchRows } = await db.query(
      'SELECT match_score FROM job_matches WHERE user_id = $1 AND job_id = $2',
      [user.userId, withJob.job_id]
    );
    matchRows[0]
      ? ok('a match row was written for the lead', `${matchRows[0].match_score}%`)
      : bad('a match row was written for the lead');

    // And the score then shows up in the ranked list (REQ-12.6).
    r = await api('GET', '/whatsapp/leads', { token: user.token });
    const scored = (r.data?.items || []).find((i) => i.id === withJob.id);
    scored?.match_score !== null && scored?.match_score !== undefined
      ? ok('the list shows the match score', `${scored.match_score}%`)
      : bad('the list shows the match score');

    const scores = (r.data?.items || []).map((i) => i.match_score).filter((s) => s !== null);
    const sorted = [...scores].sort((a, b) => b - a);
    JSON.stringify(scores) === JSON.stringify(sorted)
      ? ok('leads are ranked by match quality')
      : bad('leads are ranked by match quality', `${scores.join(', ')}`);
  }

  await db.query('DELETE FROM resumes WHERE resume_id = $1', [resumeRows[0].resume_id]);
}

// ── Session routes without a connection ─────────────────────────────────

async function testSessionGuards(user) {
  console.log('\n── Session state (REQ-12.1, 12.2, 12.3, 12.8) ──');

  whatsappSessionService._reset();

  let r = await api('GET', '/whatsapp/status', { token: user.token });
  is('status works when disconnected', r.status, 200);
  is('status reports disconnected', r.data?.whatsapp?.status, 'disconnected');
  is('status reports not connected', r.data?.whatsapp?.connected, false);
  is('status always declares read-only', r.data?.whatsapp?.read_only, true);
  r.data?.whatsapp?.library_installed
    ? ok('whatsapp-web.js is installed')
    : bad('whatsapp-web.js is installed', 'run: npm install whatsapp-web.js qrcode');
  r.data?.whatsapp?.counters
    ? ok('status reports ingestion counters')
    : bad('status reports ingestion counters');

  r = await api('GET', '/whatsapp/chats', { token: user.token });
  is('listing chats without a session is 409', r.status, 409);
  r.data?.message?.toLowerCase().includes('qr')
    ? ok('the message tells the user to scan a QR code')
    : bad('the message tells the user to scan a QR code', r.data?.message);

  r = await api('DELETE', '/whatsapp/session', { token: user.token });
  is('disconnecting when not connected is 409', r.status, 409);

  // REQ-12.3: monitored chat selection.
  r = await api('PUT', '/whatsapp/chats/monitored', {
    token: user.token,
    body: { monitored_chats: ['123@g.us', '456@g.us'] },
  });
  is('monitored chats can be set', r.status, 200);
  is('two chats are monitored', (r.data?.monitored_chats || []).length, 2);
  is('monitoring-all is off', r.data?.monitoring_all, false);

  r = await api('PUT', '/whatsapp/chats/monitored', {
    token: user.token,
    body: { monitored_chats: [] },
  });
  is('an empty list means watch everything', r.data?.monitoring_all, true);

  // The isMonitored check runs IN THIS PROCESS, so the selection has to be set
  // in this process too. Going through HTTP would change the state in the
  // backend's process and leave this one untouched — an earlier version of
  // this test did exactly that, and "a monitored chat passes" only passed
  // because the local list was still empty and everything passes then.
  whatsappSessionService.setMonitoredChats(['123@g.us', '456@g.us']);
  is('a monitored chat passes', whatsappSessionService._isMonitored('123@g.us'), true);
  is('an unmonitored chat does not pass', whatsappSessionService._isMonitored('999@g.us'), false);

  whatsappSessionService.setMonitoredChats([]);
  is('with no selection every chat passes', whatsappSessionService._isMonitored('999@g.us'), true);

  r = await api('PUT', '/whatsapp/chats/monitored', {
    token: user.token,
    body: { monitored_chats: 'not-an-array' },
  });
  is('a non-array selection is rejected', r.status, 400);
}

// ── Auth and routing ────────────────────────────────────────────────────

async function testAuthAndRouting(user) {
  console.log('\n── Authentication and routing ──');

  const guarded = [
    ['GET', '/whatsapp/status'],
    ['POST', '/whatsapp/connect'],
    ['DELETE', '/whatsapp/session'],
    ['GET', '/whatsapp/chats'],
    ['PUT', '/whatsapp/chats/monitored'],
    ['GET', '/whatsapp/leads'],
    ['GET', '/whatsapp/leads/1'],
    ['POST', '/whatsapp/leads/1/match'],
    ['POST', '/whatsapp/leads/retry'],
    ['POST', '/whatsapp/ingest-test'],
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
  if (allProtected) ok(`all ${guarded.length} WhatsApp routes require a JWT (SRS 5.3)`);

  // '/leads/retry' must not be matched as an id by '/leads/:id'.
  const retry = await api('POST', '/whatsapp/leads/retry', { token: user.token, body: { limit: 1 } });
  retry.status === 200
    ? ok("'/leads/retry' is not swallowed by '/leads/:id'")
    : bad("'/leads/retry' is not swallowed by '/leads/:id'", `${retry.status} ${retry.data?.message}`);

  const bogus = await api('GET', '/whatsapp/leads/not-a-number', { token: user.token });
  bogus.status === 400 || bogus.status === 404
    ? ok('a non-numeric lead id is rejected cleanly', `${bogus.status}`)
    : bad('a non-numeric lead id is rejected cleanly', `${bogus.status}`);

  const missing = await api('GET', '/whatsapp/leads/99999999', { token: user.token });
  is('an unknown lead id is 404', missing.status, 404);

  const empty = await api('POST', '/whatsapp/ingest-test', { token: user.token, body: { text: '   ' } });
  is('an empty test message is rejected', empty.status, 400);
}

// ── Cleanup ─────────────────────────────────────────────────────────────

async function cleanup() {
  try {
    // Jobs promoted from test leads, then the leads themselves.
    await db.query("DELETE FROM jobs WHERE source = 'whatsapp' AND job_url LIKE 'whatsapp://lead/%'");
    await whatsappLeadRepository.removeByChannel(TEST_CHANNEL);
    if (createdEmails.length > 0) {
      await db.query('DELETE FROM users WHERE email = ANY($1)', [createdEmails]);
      await db.query('DELETE FROM email_otps WHERE email = ANY($1)', [createdEmails]);
    }
    console.log('\n  Cleaned up test users, leads and promoted jobs.');
  } catch (err) {
    console.log(`\n  Cleanup warning: ${err.message}`);
  }
}

async function run() {
  console.log('='.repeat(68));
  console.log('  Meridian — WhatsApp job lead tests (Module 8)');
  console.log('='.repeat(68));

  try {
    await fetch(`${BASE}/health`);
  } catch {
    console.error(`\n  Cannot reach ${BASE}. Start the backend: npm run dev\n`);
    await db.pool.end();
    process.exit(1);
  }

  try {
    const res = await fetch(`${FAKE_OPENROUTER}/__seen`);
    llmAvailable = res.ok;
  } catch {
    llmAvailable = false;
  }
  console.log(
    llmAvailable
      ? `  Fake OpenRouter: ${FAKE_OPENROUTER}`
      : '  Fake OpenRouter: not running — extraction tests will be skipped'
  );
  console.log('  No WhatsApp session is needed: the pipeline is driven directly.\n');

  try {
    const user = await makeUser('waUser');
    console.log(`  Test user: #${user.userId}\n`);

    await testReadOnly();
    await testDeduplication(user);
    await testPreFilter(user);
    await testExtraction(user);
    await testListingAndMatching(user);
    await testSessionGuards(user);
    await testAuthAndRouting(user);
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
