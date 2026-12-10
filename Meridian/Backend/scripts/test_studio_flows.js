/**
 * End-to-end tests for Module 6: the Application Studio.
 *
 *   node scripts/test_studio_flows.js
 *
 * Start all three services first:
 *   cd Backend                 && npm run dev
 *   cd freelance-assistant-ai  && python main.py
 *   python scripts/fake_openrouter.py 8899      (see below)
 *
 * WHY A FAKE OPENROUTER
 *
 * REQ-7.3 (model fallback) and REQ-7.6 (distinct messages for key, credit,
 * rate-limit and network failures) are about what happens when the provider
 * misbehaves. Those paths cannot be tested against the real API: you cannot
 * ask OpenRouter for a 402, each deliberate failure would burn one of the
 * 50 free daily requests, and the result would depend on which models happen
 * to be up today.
 *
 * So freelance-assistant-ai/.env points OPENROUTER_BASE_URL at a local script
 * that returns whatever status the test asks for. The code under test is
 * unchanged and unaware — it makes ordinary HTTPS-shaped calls to what it
 * believes is OpenRouter.
 *
 * To run against mock mode instead (no fake server, no key), set
 * LLM_MODE=mock in the AI service's .env: the provider-failure group is then
 * skipped and everything else still runs.
 *
 * NOTE ON THE RATE LIMITER
 *
 * Generation is capped at 15/hour per account, so the suite spreads its
 * generate calls across three users. That is not a workaround — it is also
 * what makes the BR-1 ownership checks meaningful.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../config/db');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const FAKE_OR = process.env.OPENROUTER_BASE_URL_TEST || 'http://127.0.0.1:8899';
const PASSWORD = 'TestPassword123';
const TMP = path.join(__dirname, '..', 'uploads', '.studiotest');

let passed = 0;
let failed = 0;
let skipped = 0;
let fakeAvailable = false;
const createdEmails = [];
const createdJobUrls = [];

const ok = (n, d = '') => { passed += 1; console.log(`  PASS  ${n}${d ? ` — ${d}` : ''}`); };
const bad = (n, d = '') => { failed += 1; console.log(`  FAIL  ${n}${d ? ` — ${d}` : ''}`); };
const skip = (n, d) => { skipped += 1; console.log(`  SKIP  ${n} — ${d}`); };
const is = (n, actual, expected) =>
  actual === expected ? ok(n) : bad(n, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

async function api(method, p, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers,
    body: form || (body ? JSON.stringify(body) : undefined),
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data };
}

/** Script the fake provider's next responses, one entry per model attempt. */
async function script(steps, defaultText) {
  const res = await fetch(`${FAKE_OR}/__control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ script: steps, ...(defaultText ? { default_text: defaultText } : {}) }),
  });
  return res.ok;
}

async function modelsTried() {
  const res = await fetch(`${FAKE_OR}/__seen`);
  const data = await res.json();
  return data.seen || [];
}

async function makeUser(labelText) {
  const email = `${labelText}_${Date.now()}_${Math.floor(Math.random() * 1e4)}@example.com`;
  createdEmails.push(email);
  await api('POST', '/auth/signup-otp', {
    body: { full_name: `${labelText} User`, email, password: PASSWORD },
  });
  const { rows } = await db.query(
    `SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER($1)
      AND purpose='SIGNUP' ORDER BY created_at DESC LIMIT 1`, [email]
  );
  if (!rows[0]) throw new Error(`could not create ${labelText} (OTP rate limit?)`);
  const r = await api('POST', '/auth/verify-signup-otp', {
    body: { email, otp: rows[0].otp_code },
  });
  if (!r.data?.token) throw new Error(`could not verify ${labelText}: ${r.data?.message}`);
  return { email, token: r.data.token, userId: r.data.user.user_id };
}

function writeResumePdf() {
  fs.mkdirSync(TMP, { recursive: true });
  const line = 'Skills: Node.js Express PostgreSQL React Git REST API JavaScript';
  const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length ${line.length + 200}>>stream
BT /F1 12 Tf 72 740 Td (${line}) Tj ET
BT /F1 12 Tf 72 720 Td (Built REST endpoints in Express and shipped PostgreSQL schemas.) Tj ET
BT /F1 12 Tf 72 700 Td (Software Engineer, Acme Labs, 2023 to 2024.) Tj ET
BT /F1 12 Tf 72 680 Td (BS Computer Science, SZABIST, 2022 to 2026.) Tj ET
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>`;
  const file = path.join(TMP, 'resume.pdf');
  fs.writeFileSync(file, pdf);
  return file;
}

async function uploadAndParse(user) {
  const file = writeResumePdf();
  const fd = new FormData();
  fd.append('resume', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), 'resume.pdf');
  const up = await api('POST', '/resume/upload', { token: user.token, form: fd });
  if (up.status !== 201) throw new Error(`upload failed: ${up.status} ${up.data?.message}`);

  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 700));
    const { rows } = await db.query(
      'SELECT status FROM resumes WHERE resume_id=$1', [up.data.resume.resume_id]
    );
    if (rows[0]?.status === 'processed') return up.data.resume.resume_id;
    if (rows[0]?.status === 'failed') throw new Error('resume parsing failed');
  }
  throw new Error('resume parsing timed out — is the AI service running?');
}

/** A job plus a match record for it, which REQ-7.2 requires before generating. */
async function makeMatchedJob(user, resumeId, { title, company, matched, missing, score }) {
  const url = `https://example.com/studio-job-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  createdJobUrls.push(url);

  const { rows } = await db.query(
    `INSERT INTO jobs (title, company, location, description, job_url,
                       employment_type, source, is_remote, fetched_at)
     VALUES ($1,$2,'Remote',$3,$4,'Full-time','sample',true,NOW())
     RETURNING job_id`,
    [
      title, company,
      'We need a backend developer comfortable with Node.js, Express and PostgreSQL. '
        + 'Experience with Docker and AWS is a plus. You will own API design end to end.',
      url,
    ]
  );
  const jobId = rows[0].job_id;

  await db.query(
    `INSERT INTO job_matches (user_id, resume_id, job_id, match_score, skill_overlap,
                              tfidf_score, matched_skills, missing_skills, matched_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())`,
    [user.userId, resumeId, jobId, score, 70, 30, JSON.stringify(matched), JSON.stringify(missing)]
  );
  return jobId;
}

async function makeUnmatchedJob() {
  const url = `https://example.com/studio-unmatched-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  createdJobUrls.push(url);
  const { rows } = await db.query(
    `INSERT INTO jobs (title, company, description, job_url, source, fetched_at)
     VALUES ('Unmatched Role','Nowhere Inc','Some description.',$1,'sample',NOW())
     RETURNING job_id`,
    [url]
  );
  return rows[0].job_id;
}

const VALID_TAILORED = JSON.stringify({
  summary: 'Backend developer with hands-on Node.js, Express and PostgreSQL experience.',
  skills: ['Node.js', 'Express', 'PostgreSQL', 'REST API', 'Git'],
  experience: [
    {
      role: 'Software Engineer',
      company: 'Acme Labs',
      period: '2023 to 2024',
      bullets: ['Built REST endpoints in Express.', 'Shipped PostgreSQL schemas.'],
    },
  ],
  education: [
    { qualification: 'BS Computer Science', institution: 'SZABIST', period: '2022 to 2026' },
  ],
  keywords_added: ['backend API development', 'API design'],
});

// ── Gates and prerequisites (REQ-7.2, BR-2, BR-3) ───────────────────────

async function testGates(userNoResume, userA, resumeId) {
  console.log('\n── Prerequisites and gates (REQ-7.2, BR-2, BR-3) ──');

  let r = await api('POST', '/proposals/generate', {
    token: userNoResume.token,
    body: { job_id: 1, content_type: 'cover_letter' },
  });
  is('no active resume is rejected', r.status, 400);
  r.data?.message?.toLowerCase().includes('resume')
    ? ok('message names the resume as the problem')
    : bad('message names the resume as the problem', r.data?.message);

  const unmatched = await makeUnmatchedJob();
  r = await api('POST', '/proposals/generate', {
    token: userA.token,
    body: { job_id: unmatched, content_type: 'cover_letter' },
  });
  is('unmatched job is rejected (BR-3)', r.status, 409);
  is(
    'uses the exact SRS wording',
    r.data?.message,
    'Run job matching before generating a proposal.'
  );

  r = await api('POST', '/proposals/generate', {
    token: userA.token,
    body: { job_id: 99999999, content_type: 'cover_letter' },
  });
  is('nonexistent job is 404', r.status, 404);

  r = await api('POST', '/proposals/generate', {
    token: userA.token,
    body: { job_id: 1, content_type: 'haiku' },
  });
  is('unknown content_type is rejected', r.status, 400);

  r = await api('POST', '/proposals/generate', { token: userA.token, body: {} });
  is('missing job_id is rejected', r.status, 400);

  r = await api('POST', '/proposals/generate', {
    token: userA.token,
    body: { job_id: 'abc', content_type: 'cover_letter' },
  });
  is('non-numeric job_id is rejected', r.status, 400);

  // The gate must come BEFORE the model is called, or a rejected request still
  // costs a request from the daily allowance.
  if (fakeAvailable) {
    await script([{ status: 200 }]);
    await api('POST', '/proposals/generate', {
      token: userA.token,
      body: { job_id: unmatched, content_type: 'cover_letter' },
    });
    const tried = await modelsTried();
    is('a gated request never reaches the provider', tried.length, 0);
  } else {
    skip('a gated request never reaches the provider', 'fake provider not running');
  }

  return { resumeId };
}

// ── Generation happy path (REQ-7.1, REQ-7.4) ────────────────────────────

async function testGeneration(userA, resumeId) {
  console.log('\n── Generation (REQ-7.1, REQ-7.4) ──');

  const jobId = await makeMatchedJob(userA, resumeId, {
    title: 'Backend Developer',
    company: 'Acme Corp',
    matched: ['Node.js', 'Express', 'PostgreSQL'],
    missing: ['Docker', 'AWS'],
    score: 72.5,
  });

  if (fakeAvailable) await script([{ status: 200 }]);

  const before = await db.query('SELECT COUNT(*)::int n FROM proposals WHERE user_id=$1', [userA.userId]);

  let r = await api('POST', '/proposals/generate', {
    token: userA.token,
    body: { job_id: jobId, content_type: 'cover_letter', tone: 'professional' },
  });

  if (r.status !== 200) {
    bad('cover letter generates', `${r.status} ${r.data?.message}`);
    return { jobId };
  }
  ok('cover letter generates');

  r.data.text && r.data.text.length > 50
    ? ok('returns substantive text', `${r.data.text.length} chars`)
    : bad('returns substantive text', JSON.stringify(r.data.text));

  is('content_type echoed', r.data.content_type, 'cover_letter');
  r.data.model_used ? ok('names the model that answered', r.data.model_used) : bad('names the model that answered');
  Array.isArray(r.data.attempts) && r.data.attempts.length >= 1
    ? ok('reports per-model attempts')
    : bad('reports per-model attempts', JSON.stringify(r.data.attempts));

  // REQ-7.4 — nothing stored until the user clicks Save.
  is('response declares nothing was saved', r.data.saved, false);
  const after = await db.query('SELECT COUNT(*)::int n FROM proposals WHERE user_id=$1', [userA.userId]);
  is('no database row was created (REQ-7.4)', after.rows[0].n, before.rows[0].n);

  // The prompt must actually be grounded: the job and match data reach it.
  if (fakeAvailable) {
    const tried = await modelsTried();
    tried.length === 1 ? ok('one model call per generation') : bad('one model call per generation', `${tried}`);

    is('live output is not flagged as mock', r.data.is_mock, false);
  } else {
    // Mock mode. Unlabelled placeholder text is the bug that shipped sample
    // jobs the user could click Apply on, so the labelling is asserted, not
    // assumed: the flag, the model name and the text itself must all say so.
    is('mock output is flagged is_mock', r.data.is_mock, true);
    is('mock output names "mock" as the model', r.data.model_used, 'mock');
    r.data.text.includes('[MOCK OUTPUT')
      ? ok('mock text carries a visible MOCK marker')
      : bad('mock text carries a visible MOCK marker', r.data.text.slice(0, 60));
  }

  // A proposal is a different document from a cover letter, not a relabelling.
  if (fakeAvailable) await script([{ status: 200, text: 'Hi — I can help with your API work.\n\n- Review the schema\n- Build the endpoints\n\nWhat is your deadline?' }]);
  r = await api('POST', '/proposals/generate', {
    token: userA.token,
    body: { job_id: jobId, content_type: 'proposal' },
  });
  is('freelance proposal generates', r.status, 200);
  is('proposal content_type echoed', r.data?.content_type, 'proposal');

  return { jobId, sampleText: r.data?.text || 'placeholder' };
}

// ── Provider failures (REQ-7.3, REQ-7.6) ────────────────────────────────

async function testProviderFailures(userB, resumeId) {
  console.log('\n── Provider failures and fallback (REQ-7.3, REQ-7.6) ──');

  if (!fakeAvailable) {
    skip('provider failure matrix', 'fake provider not running (LLM_MODE=mock?)');
    return;
  }

  const jobId = await makeMatchedJob(userB, resumeId, {
    title: 'API Engineer',
    company: 'Beta Ltd',
    matched: ['Node.js'],
    missing: ['Kubernetes'],
    score: 55,
  });

  const gen = (type = 'cover_letter') =>
    api('POST', '/proposals/generate', {
      token: userB.token,
      body: { job_id: jobId, content_type: type },
    });

  // 1. Rate limit on the first model -> the second answers.
  await script([{ status: 429 }, { status: 200 }]);
  let r = await gen();
  is('429 on model 1 falls back and succeeds', r.status, 200);
  let tried = await modelsTried();
  is('two models were tried', tried.length, 2);
  r.data?.model_used === tried[1]
    ? ok('the model that answered is reported', r.data.model_used)
    : bad('the model that answered is reported', `${r.data?.model_used} vs ${tried[1]}`);
  (r.data?.attempts || []).length === 2 && r.data.attempts[0].ok === false && r.data.attempts[1].ok === true
    ? ok('attempts record the failure then the success')
    : bad('attempts record the failure then the success', JSON.stringify(r.data?.attempts));

  // 2. A retired model id — exactly google/gemini-2.0-flash-001's situation.
  await script([{ status: 404, body: { error: { message: 'No endpoints found' } } }, { status: 200 }]);
  r = await gen();
  is('a retired model id is skipped, not fatal', r.status, 200);

  // 3. Provider outage on two models, third answers.
  await script([{ status: 500 }, { status: 503 }, { status: 200 }]);
  r = await gen();
  is('walks the whole chain on 5xx', r.status, 200);
  tried = await modelsTried();
  is('all three models were tried', tried.length, 3);

  // 4. Every model rate limited.
  await script([{ status: 429 }, { status: 429 }, { status: 429 }]);
  r = await gen();
  is('all models rate limited returns 429', r.status, 429);
  r.data?.message?.includes('account-wide')
    ? ok('explains the shared account-wide daily cap')
    : bad('explains the shared account-wide daily cap', r.data?.message);

  // 5. THE IMPORTANT ONE. SRS 4.7.2: "An invalid key is reported as a server
  //    error and does not log the user out." The frontend clears the session
  //    on any 401, so a 401 here would throw the user to the login screen
  //    because of a server-side key problem they cannot fix.
  await script([{ status: 401, body: { error: { message: 'User not found' } } }, { status: 200 }]);
  r = await gen();
  r.status !== 401
    ? ok('an invalid provider key is NOT reported as 401', `got ${r.status}`)
    : bad('an invalid provider key is NOT reported as 401', 'got 401 — this would log the user out');
  is('invalid provider key is a server error', r.status, 502);
  tried = await modelsTried();
  is('an invalid key does not walk the chain', tried.length, 1);
  r.data?.message?.includes('OPENROUTER_API_KEY')
    ? ok('message names the setting to fix')
    : bad('message names the setting to fix', r.data?.message);

  // 6. Out of credit.
  await script([{ status: 402, body: { error: { message: 'Insufficient credits' } } }, { status: 200 }]);
  r = await gen();
  is('out of credit is reported as 402', r.status, 402);
  is('out of credit does not walk the chain', (await modelsTried()).length, 1);
  r.data?.message?.toLowerCase().includes('credit')
    ? ok('credit message is specific')
    : bad('credit message is specific', r.data?.message);

  // 7. Four distinct classes produced four distinct statuses (REQ-7.6).
  const seen = new Set([429, 502, 402]);
  await script([{ status: 503 }, { status: 503 }, { status: 503 }]);
  r = await gen();
  seen.add(r.status);
  is('provider outage is reported as 503', r.status, 503);
  seen.size === 4
    ? ok('four failure classes map to four distinct statuses (REQ-7.6)')
    : bad('four failure classes map to four distinct statuses', [...seen].join(', '));

  // 8. A 200 carrying garbage must not be surfaced as content.
  await script([{ status: 200, body: { choices: [] } }, { status: 200 }]);
  r = await gen();
  is('an empty provider answer falls through', r.status, 200);

  await script([{ status: 200, raw: '<html>502 Bad Gateway</html>' }, { status: 200 }]);
  r = await gen();
  is('a non-JSON provider body falls through', r.status, 200);
}

// ── Tailored resume (REQ-8.x) ───────────────────────────────────────────

async function testTailoredResume(userC, resumeId) {
  console.log('\n── Tailored resume (REQ-8.1 to REQ-8.6) ──');

  const jobId = await makeMatchedJob(userC, resumeId, {
    title: 'Senior Backend Developer',
    company: 'Gamma Inc',
    matched: ['Node.js', 'PostgreSQL'],
    missing: ['Docker', 'GraphQL'],
    score: 64,
  });

  const { rows: beforeRows } = await db.query(
    'SELECT raw_text, extracted_skills FROM resumes WHERE resume_id=$1', [resumeId]
  );
  const notifBefore = await db.query(
    'SELECT COUNT(*)::int n FROM notifications WHERE user_id=$1', [userC.userId]
  );

  if (fakeAvailable) await script([{ status: 200, text: VALID_TAILORED }]);

  let r = await api('POST', '/proposals/tailor-resume', {
    token: userC.token,
    body: { job_id: jobId },
  });

  if (r.status !== 200) {
    bad('tailored resume generates', `${r.status} ${r.data?.message}`);
  } else {
    ok('tailored resume generates');

    const s = r.data.structured;
    s && typeof s.summary === 'string' ? ok('returns a summary (REQ-8.2)') : bad('returns a summary (REQ-8.2)');
    Array.isArray(s?.skills) ? ok('returns skills (REQ-8.2)') : bad('returns skills (REQ-8.2)');
    Array.isArray(s?.experience) ? ok('returns experience (REQ-8.2)') : bad('returns experience (REQ-8.2)');
    Array.isArray(s?.education) ? ok('returns education (REQ-8.2)') : bad('returns education (REQ-8.2)');
    Array.isArray(r.data.keywords_added)
      ? ok('lists keywords added (REQ-8.3)', r.data.keywords_added.join(', ') || 'none')
      : bad('lists keywords added (REQ-8.3)');
    // The exported text has to survive an applicant tracking system, so the
    // assertions are about ATS parseability, not just "some text came back".
    const text = String(r.data.text || '');
    const lines = text.split('\n');

    text.includes('SUMMARY') && text.includes('SKILLS') && text.includes('EXPERIENCE')
      ? ok('uses section headings an ATS recognises')
      : bad('uses section headings an ATS recognises', text.slice(0, 120));

    // An ATS builds the candidate record from the opening lines.
    lines[0] && lines[0].includes('studioC')
      ? ok("the candidate's name is the first line")
      : bad("the candidate's name is the first line", lines[0]);

    lines.slice(0, 5).join('\n').includes('@')
      ? ok('contact email is in the header block')
      : bad('contact email is in the header block', lines.slice(0, 5).join(' / '));

    // REGRESSION GUARD: keywords_added is a review aid shown in the UI. In the
    // document it reads to an ATS as a block of bare keywords — the shape of
    // keyword stuffing — and tells a recruiter the resume was tuned for their
    // listing. It used to be written into the export.
    !text.toUpperCase().includes('KEYWORDS')
      ? ok('added keywords are NOT written into the resume')
      : bad('added keywords are NOT written into the resume', 'keyword block leaked into the export');

    !text.includes('\t') && !text.includes('\n  - ') && !text.includes('\n\n\n')
      ? ok('no tabs, indented bullets or triple blank lines')
      : bad('no tabs, indented bullets or triple blank lines');

    Array.isArray(r.data.missing_contact_fields)
      ? ok('reports which ATS contact fields are missing',
          r.data.missing_contact_fields.join(', ') || 'none')
      : bad('reports which ATS contact fields are missing');
    is('declares nothing was saved', r.data.saved, false);
  }

  // REQ-8.6: the original resume must be untouched.
  const { rows: afterRows } = await db.query(
    'SELECT raw_text, extracted_skills FROM resumes WHERE resume_id=$1', [resumeId]
  );
  is('original resume text unchanged (REQ-8.6)', afterRows[0].raw_text, beforeRows[0].raw_text);
  is('original extracted skills unchanged (REQ-8.6)', afterRows[0].extracted_skills, beforeRows[0].extracted_skills);

  // SRS 4.8.2 step 3 asks for a notification once the result is shown.
  const notifAfter = await db.query(
    'SELECT COUNT(*)::int n FROM notifications WHERE user_id=$1', [userC.userId]
  );
  notifAfter.rows[0].n > notifBefore.rows[0].n
    ? ok('a notification is created')
    : bad('a notification is created', `${notifBefore.rows[0].n} -> ${notifAfter.rows[0].n}`);

  // SRS 4.8.2 "Alternate Flow (Invalid AI output)".
  if (fakeAvailable) {
    await script([{ status: 200, text: 'I am sorry, I cannot produce that.' }]);
    r = await api('POST', '/proposals/tailor-resume', { token: userC.token, body: { job_id: jobId } });
    is('non-JSON AI output is rejected as 422', r.status, 422);
    r.data?.message?.toLowerCase().includes('unexpected format')
      ? ok('message asks the user to try again')
      : bad('message asks the user to try again', r.data?.message);

    await script([{ status: 200, text: '{"summary":"x","skills":"not-an-array","experience":[],"education":[]}' }]);
    r = await api('POST', '/proposals/tailor-resume', { token: userC.token, body: { job_id: jobId } });
    is('structurally wrong JSON is rejected (REQ-8.2)', r.status, 422);

    const { rows } = await db.query(
      'SELECT COUNT(*)::int n FROM proposals WHERE user_id=$1', [userC.userId]
    );
    is('a rejected tailoring stores nothing', rows[0].n, 0);
  } else {
    skip('invalid AI output handling', 'fake provider not running');
  }

  return jobId;
}

// ── Save, history and lifecycle (REQ-9.x, REQ-7.5) ──────────────────────

async function testHistory(userA, jobId, text) {
  console.log('\n── Save, history and lifecycle (REQ-9.x, REQ-7.5) ──');

  let r = await api('POST', '/proposals', {
    token: userA.token,
    body: {
      job_id: jobId,
      proposal_type: 'cover_letter',
      proposal_text: text,
      model_used: 'test/alpha:free',
      is_mock: false,
    },
  });
  is('save returns 201', r.status, 201);
  const id = r.data?.proposal?.proposal_id;
  id ? ok('save returns the new id', `#${id}`) : bad('save returns the new id');
  is('saved with status draft (REQ-9.1)', r.data?.proposal?.status, 'draft');
  is('model_used persisted', r.data?.proposal?.model_used, 'test/alpha:free');
  is('is_mock persisted', r.data?.proposal?.is_mock, false);

  // Mock output must stay labelled in storage.
  r = await api('POST', '/proposals', {
    token: userA.token,
    body: {
      job_id: jobId, proposal_type: 'proposal',
      proposal_text: '[MOCK OUTPUT] placeholder', model_used: 'mock', is_mock: true,
    },
  });
  is('mock output is stored flagged as mock', r.data?.proposal?.is_mock, true);
  const mockId = r.data?.proposal?.proposal_id;

  // Validation
  r = await api('POST', '/proposals', {
    token: userA.token,
    body: { job_id: jobId, proposal_type: 'cover_letter', proposal_text: '   ' },
  });
  is('empty text is rejected', r.status, 400);

  r = await api('POST', '/proposals', {
    token: userA.token,
    body: { job_id: jobId, proposal_type: 'novel', proposal_text: 'x' },
  });
  is('unknown proposal_type is rejected', r.status, 400);

  r = await api('POST', '/proposals', {
    token: userA.token,
    body: { job_id: jobId, proposal_type: 'cover_letter', proposal_text: 'x'.repeat(60001) },
  });
  is('oversized text is rejected', r.status, 413);

  // Listing and filters (REQ-9.4)
  r = await api('GET', '/proposals', { token: userA.token });
  is('list returns 200', r.status, 200);
  (r.data?.items || []).length >= 2 ? ok('saved items are listed') : bad('saved items are listed', `${r.data?.items?.length}`);
  r.data?.counts?.draft >= 2 ? ok('status counts are reported') : bad('status counts are reported', JSON.stringify(r.data?.counts));
  r.data?.items?.[0]?.job_title ? ok('list joins the job title') : bad('list joins the job title');
  r.data?.items?.[0]?.preview ? ok('list returns a preview, not the full text') : bad('list returns a preview');

  r = await api('GET', '/proposals?search=Acme', { token: userA.token });
  (r.data?.items || []).length > 0
    ? ok('search by company works (REQ-9.4)')
    : bad('search by company works (REQ-9.4)', `${r.data?.items?.length} results`);

  r = await api('GET', '/proposals?search=NoSuchCompanyXYZ', { token: userA.token });
  is('search with no hits returns empty', (r.data?.items || []).length, 0);

  r = await api('GET', '/proposals?type=proposal', { token: userA.token });
  (r.data?.items || []).every((i) => i.proposal_type === 'proposal')
    ? ok('type filter works (REQ-9.4)')
    : bad('type filter works (REQ-9.4)');

  r = await api('GET', '/proposals?type=bogus', { token: userA.token });
  is('unknown type filter is rejected', r.status, 400);

  r = await api('GET', '/proposals?status=bogus', { token: userA.token });
  is('unknown status filter is rejected', r.status, 400);

  // Full text
  r = await api('GET', `/proposals/${id}`, { token: userA.token });
  is('detail returns 200', r.status, 200);
  is('detail returns the full text', r.data?.proposal?.proposal_text, text);

  // Edit (REQ-7.5)
  r = await api('PATCH', `/proposals/${id}/text`, {
    token: userA.token,
    body: { proposal_text: 'Edited by the user before sending.' },
  });
  is('text update returns 200', r.status, 200);
  const { rows: edited } = await db.query('SELECT proposal_text FROM proposals WHERE proposal_id=$1', [id]);
  is('edit is persisted (REQ-7.5)', edited[0].proposal_text, 'Edited by the user before sending.');

  r = await api('PATCH', `/proposals/${id}/text`, { token: userA.token, body: { proposal_text: '' } });
  is('empty edit is rejected', r.status, 400);

  // Lifecycle (REQ-9.2, REQ-9.3, BR-4)
  for (const status of ['sent', 'interviewing', 'archived', 'draft']) {
    r = await api('PATCH', `/proposals/${id}/status`, { token: userA.token, body: { status } });
    is(`status can be set to ${status} (REQ-9.2)`, r.data?.proposal?.status, status);
  }

  for (const badStatus of ['rejected', 'DRAFT', '', null, 'draft; DROP TABLE proposals']) {
    r = await api('PATCH', `/proposals/${id}/status`, { token: userA.token, body: { status: badStatus } });
    r.status === 400
      ? ok(`invalid status ${JSON.stringify(badStatus)} rejected (REQ-9.3)`)
      : bad(`invalid status ${JSON.stringify(badStatus)} rejected (REQ-9.3)`, `got ${r.status}`);
  }

  const { rows: stillThere } = await db.query('SELECT COUNT(*)::int n FROM proposals');
  stillThere[0].n > 0 ? ok('the table survived the injection attempt') : bad('the table survived the injection attempt');

  // updated_at moves with a status change (REQ-9.2's "record the time").
  const { rows: t1 } = await db.query('SELECT updated_at FROM proposals WHERE proposal_id=$1', [id]);
  await new Promise((res) => setTimeout(res, 1100));
  await api('PATCH', `/proposals/${id}/status`, { token: userA.token, body: { status: 'sent' } });
  const { rows: t2 } = await db.query('SELECT updated_at FROM proposals WHERE proposal_id=$1', [id]);
  new Date(t2[0].updated_at) > new Date(t1[0].updated_at)
    ? ok('updated_at records the change time (REQ-9.2)')
    : bad('updated_at records the change time (REQ-9.2)');

  // Delete (REQ-9.5)
  r = await api('DELETE', `/proposals/${mockId}`, { token: userA.token });
  is('delete returns 200', r.status, 200);
  const { rows: gone } = await db.query('SELECT COUNT(*)::int n FROM proposals WHERE proposal_id=$1', [mockId]);
  is('the row is gone', gone[0].n, 0);
  r = await api('DELETE', `/proposals/${mockId}`, { token: userA.token });
  is('deleting it twice is 404', r.status, 404);

  return id;
}

// ── Ownership (BR-1, SRS 5.3) ───────────────────────────────────────────

async function testOwnership(userA, intruder, proposalId) {
  console.log('\n── Ownership isolation (BR-1, SRS 5.3) ──');

  let r = await api('GET', `/proposals/${proposalId}`, { token: intruder.token });
  is("another user cannot read someone's item", r.status, 404);
  r.data?.message && !r.data.message.toLowerCase().includes('forbidden')
    ? ok('does not confirm the item exists')
    : bad('does not confirm the item exists', r.data?.message);

  r = await api('PATCH', `/proposals/${proposalId}/status`, {
    token: intruder.token, body: { status: 'archived' },
  });
  is('another user cannot change its status', r.status, 404);

  r = await api('PATCH', `/proposals/${proposalId}/text`, {
    token: intruder.token, body: { proposal_text: 'hijacked' },
  });
  is('another user cannot edit its text', r.status, 404);

  r = await api('DELETE', `/proposals/${proposalId}`, { token: intruder.token });
  is('another user cannot delete it', r.status, 404);

  const { rows } = await db.query('SELECT proposal_text FROM proposals WHERE proposal_id=$1', [proposalId]);
  rows[0] && rows[0].proposal_text !== 'hijacked'
    ? ok('the item is intact after the attempts')
    : bad('the item is intact after the attempts');

  r = await api('GET', '/proposals', { token: intruder.token });
  is("another user's list does not include it", (r.data?.items || []).length, 0);

  // Searching cannot be used to enumerate other users' items either.
  r = await api('GET', '/proposals?search=Acme', { token: intruder.token });
  is('search is scoped to the caller', (r.data?.items || []).length, 0);
}

// ── Auth and config ─────────────────────────────────────────────────────

async function testAuthAndStatus(userA) {
  console.log('\n── Authentication and configuration ──');

  const routes = [
    ['POST', '/proposals/generate'],
    ['POST', '/proposals/tailor-resume'],
    ['GET', '/proposals'],
    ['POST', '/proposals'],
    ['GET', '/proposals/1'],
    ['PATCH', '/proposals/1/text'],
    ['PATCH', '/proposals/1/status'],
    ['DELETE', '/proposals/1'],
    ['GET', '/proposals/llm-status'],
  ];
  let allProtected = true;
  for (const [method, p] of routes) {
    // fetch() refuses a body on GET, so only send one where the verb allows it.
    const sendBody = method !== 'GET' && method !== 'DELETE';
    const r = await api(method, p, sendBody ? { body: { x: 1 } } : {});
    if (r.status !== 401) {
      allProtected = false;
      bad(`${method} ${p} requires a token`, `got ${r.status}`);
    }
  }
  if (allProtected) ok(`all ${routes.length} studio routes require a JWT (SRS 5.3)`);

  const r = await api('GET', '/proposals/llm-status', { token: userA.token });
  is('llm-status returns 200', r.status, 200);
  r.data?.llm ? ok('llm-status reports configuration') : bad('llm-status reports configuration');
  Array.isArray(r.data?.llm?.models) && r.data.llm.models.length > 0
    ? ok('reports the fallback chain', `${r.data.llm.models.length} models`)
    : bad('reports the fallback chain', JSON.stringify(r.data?.llm));
  if (fakeAvailable) {
    r.data?.llm?.free_model_daily_requests?.remaining !== undefined
      ? ok('reports remaining free-tier allowance')
      : bad('reports remaining free-tier allowance', JSON.stringify(r.data?.llm));
  }

  // '/llm-status' must not be swallowed by '/:id'.
  r.status === 200 ? ok("'/llm-status' is not matched as an id") : bad("'/llm-status' is not matched as an id");
}

// ── Cleanup ─────────────────────────────────────────────────────────────

async function cleanup() {
  try {
    if (createdEmails.length > 0) {
      await db.query('DELETE FROM users WHERE email = ANY($1)', [createdEmails]);
      await db.query('DELETE FROM email_otps WHERE email = ANY($1)', [createdEmails]);
    }
    // Only fixtures: every test job URL is on example.com and was recorded.
    if (createdJobUrls.length > 0) {
      await db.query('DELETE FROM jobs WHERE job_url = ANY($1)', [createdJobUrls]);
    }
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log('\n  Cleaned up test users, fixture jobs and temp files.');
  } catch (err) {
    console.log(`\n  Cleanup warning: ${err.message}`);
  }
}

async function run() {
  console.log('='.repeat(66));
  console.log('  Meridian — Application Studio tests (Module 6)');
  console.log('='.repeat(66));

  try { await fetch(`${BASE}/health`); }
  catch {
    console.error(`\n  Cannot reach ${BASE}. Start the backend: npm run dev\n`);
    await db.pool.end();
    process.exit(1);
  }

  try {
    const res = await fetch(`${FAKE_OR}/__seen`);
    fakeAvailable = res.ok;
  } catch { fakeAvailable = false; }
  console.log(
    fakeAvailable
      ? `  Fake provider: ${FAKE_OR} (failure matrix will run)`
      : '  Fake provider: not running — provider-failure tests will be skipped'
  );

  try {
    const userA = await makeUser('studioA');
    const userB = await makeUser('studioB');
    const userC = await makeUser('studioC');
    const userNoResume = await makeUser('studioNR');
    console.log(`  Test users: #${userA.userId} #${userB.userId} #${userC.userId} #${userNoResume.userId}`);

    const resumeA = await uploadAndParse(userA);
    const resumeB = await uploadAndParse(userB);
    const resumeC = await uploadAndParse(userC);
    console.log('  Resumes parsed for all three users\n');

    await testGates(userNoResume, userA, resumeA);
    const { jobId, sampleText } = await testGeneration(userA, resumeA);
    await testProviderFailures(userB, resumeB);
    await testTailoredResume(userC, resumeC);
    const proposalId = await testHistory(userA, jobId, sampleText || 'Fallback text for save tests.');
    await testOwnership(userA, userB, proposalId);
    await testAuthAndStatus(userA);
  } catch (err) {
    bad('test run', err.message);
    console.error(err);
  } finally {
    await cleanup();
  }

  console.log('\n' + '='.repeat(66));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(66) + '\n');

  await db.pool.end();
  process.exit(failed > 0 ? 1 : 0);
}

run();
