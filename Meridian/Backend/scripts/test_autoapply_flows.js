/**
 * Tests for Module 9: Auto-Apply (SRS 4.13) and Junni (SRS 4.14).
 *
 *   node scripts/test_autoapply_flows.js
 *
 * Start these first:
 *   cd Backend                 && npm run dev
 *   cd freelance-assistant-ai  && python main.py          (for Junni)
 *   node scripts/test_form_server.js 8897                 (started here if absent)
 *
 * The browser half of the suite needs Chrome. If Chrome is missing those
 * tests SKIP with a clear reason rather than failing — the policy half,
 * which is where the safety requirements live, runs regardless.
 *
 * Set AUTO_APPLY_ALLOW_LOCAL=true and AUTO_APPLY_HEADLESS=true in the
 * backend's environment before starting it, or the loopback guard will
 * (correctly) refuse the test form and the fill will try to open a visible
 * window on a machine with no display.
 */

require('dotenv').config();
const { spawn } = require('child_process');
const path = require('path');
const db = require('../config/db');
const policy = require('../services/autoApplyPolicy');
const notificationService = require('../services/notificationService');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const FORM_PORT = 8897;
const FORM_BASE = `http://127.0.0.1:${FORM_PORT}`;
const PASSWORD = 'TestPassword123';

let passed = 0;
let failed = 0;
let skipped = 0;
let formServer = null;
const createdEmails = [];
const createdJobUrls = [];

const ok = (n, d = '') => { passed += 1; console.log(`  PASS  ${n}${d ? ` — ${d}` : ''}`); };
const bad = (n, d = '') => { failed += 1; console.log(`  FAIL  ${n}${d ? ` — ${d}` : ''}`); };
const skip = (n, d) => { skipped += 1; console.log(`  SKIP  ${n} — ${d}`); };
const is = (n, actual, expected) =>
  actual === expected
    ? ok(n)
    : bad(n, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const truthy = (n, v, d = '') => (v ? ok(n) : bad(n, d || `expected truthy, got ${JSON.stringify(v)}`));

async function api(method, p, { token, body, timeout = 200000 } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  } finally {
    clearTimeout(t);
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
  if (!r.data?.token) throw new Error(`could not verify ${labelText}`);
  return { email, token: r.data.token, userId: r.data.user.user_id };
}

// ═══════════════════════════════════════════════════════════════════════
// PART 1 — Policy. Pure functions, no browser, no server.
// ═══════════════════════════════════════════════════════════════════════

function testBlockedDomains() {
  console.log('\n── REQ-13.2: blocked domains, checked before any browser ──');

  const mustBlock = [
    'https://www.linkedin.com/jobs/view/12345',
    'https://linkedin.com/jobs/view/1',
    'https://uk.indeed.com/viewjob?jk=abc',
    'https://www.glassdoor.com/job-listing/x',
    'https://careers.myworkdayjobs.com/en-US/x/job/y',
    'https://www.upwork.com/jobs/~01abc',
    'https://www.naukri.com/job-listings-x',
  ];
  for (const url of mustBlock) {
    const v = policy.checkUrl(url);
    is(`blocks ${new URL(url).hostname}`, v.allowed, false);
  }

  const mustAllow = [
    'https://careers.acme.com/apply/5521',
    'https://jobs.lever.co/acme/abc-def',
    'https://boards.greenhouse.io/acme/jobs/1',
    'https://apply.workable.com/acme/j/ABC/',
  ];
  for (const url of mustAllow) {
    const v = policy.checkUrl(url);
    is(`allows ${new URL(url).hostname}`, v.allowed, true);
  }

  // A domain that merely CONTAINS a blocked name is not blocked. "Indeed"
  // appears inside plenty of legitimate company names.
  is('allows indeedly.com (substring, not the domain)', policy.checkUrl('https://indeedly.com/apply').allowed, true);
  is('allows notlinkedin.com', policy.checkUrl('https://notlinkedin.com/x').allowed, true);

  // ...but a subdomain of a blocked domain IS blocked.
  is('blocks jobs.linkedin.com', policy.checkUrl('https://jobs.linkedin.com/x').allowed, false);

  const v = policy.checkUrl('https://www.linkedin.com/jobs/1');
  truthy('refusal names the domain', /linkedin\.com/.test(v.reason), v.reason);
  truthy('refusal tells the user what to do', /manual/i.test(v.reason), v.reason);
}

function testUrlGuards() {
  console.log('\n── URL validation and SSRF guard ──');

  is('rejects empty', policy.checkUrl('').allowed, false);
  is('rejects null', policy.checkUrl(null).allowed, false);
  is('rejects nonsense', policy.checkUrl('not a url').allowed, false);
  is('rejects javascript:', policy.checkUrl('javascript:alert(1)').allowed, false);
  is('rejects file://', policy.checkUrl('file:///etc/passwd').allowed, false);
  is('rejects data:', policy.checkUrl('data:text/html,<h1>x').allowed, false);

  // Module 8 stores promoted leads with this scheme.
  const w = policy.checkUrl('whatsapp://lead/42');
  is('rejects whatsapp:// lead URLs', w.allowed, false);
  truthy('explains the WhatsApp case specifically', /WhatsApp/.test(w.reason), w.reason);

  // SSRF: the browser runs on the server, so a private address would let a
  // job row point it at the server's own network.
  const saved = process.env.AUTO_APPLY_ALLOW_LOCAL;
  delete process.env.AUTO_APPLY_ALLOW_LOCAL;
  for (const host of [
    'http://localhost:5000/api/health',
    'http://127.0.0.1:5432/',
    'http://10.0.0.5/admin',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://169.254.169.254/latest/meta-data/',
  ]) {
    is(`blocks private ${new URL(host).hostname}`, policy.checkUrl(host).allowed, false);
  }
  if (saved !== undefined) process.env.AUTO_APPLY_ALLOW_LOCAL = saved;

  // 172.32 is public; only 172.16–172.31 is private. An over-broad rule here
  // would block real company sites.
  is('172.32.0.1 is public, not blocked', policy.isPrivateHost('172.32.0.1'), false);
  is('172.15.0.1 is public, not blocked', policy.isPrivateHost('172.15.0.1'), false);
  is('172.16.0.1 is private', policy.isPrivateHost('172.16.0.1'), true);
  is('172.31.255.254 is private', policy.isPrivateHost('172.31.255.254'), true);
}

const PROFILE = {
  full_name: 'Abdul Wajid Khan',
  email: 'wajid@example.com',
  phone: '+92 300 1234567',
  location: 'Karachi, Pakistan',
  linkedin_url: 'https://linkedin.com/in/wajid',
  github_url: 'https://github.com/wajid',
  portfolio_url: 'https://wajid.dev',
};
const CTX = {
  profile: PROFILE,
  skills: ['React', 'Node.js', 'PostgreSQL'],
  coverLetter: 'Dear hiring team, I am writing to apply...',
};

function field(overrides) {
  return {
    selector: '#x',
    tag: 'input',
    type: 'text',
    name: '',
    id: '',
    placeholder: '',
    ariaLabel: '',
    autocomplete: '',
    label: '',
    required: false,
    options: null,
    ...overrides,
  };
}

function mapOne(overrides) {
  return policy.mapFields([field(overrides)], CTX)[0];
}

function testSkipRules() {
  console.log('\n── REQ-13.4: file, CAPTCHA, security token and salary are skipped ──');

  const file = mapOne({ type: 'file', label: 'Upload your CV' });
  is('file input is skipped', file.action, 'skip');
  is('file skip is attributed to the file rule', file.rule, 'file');

  // A file input named "cover_letter" must still be skipped — the type wins
  // over the label, or the cover-letter rule would claim it.
  const trap = mapOne({ type: 'file', label: 'Cover letter', name: 'cover_letter' });
  is('file input labelled "Cover letter" is still skipped', trap.action, 'skip');
  is('...by the file rule, not the cover-letter rule', trap.rule, 'file');

  is('password is skipped', mapOne({ type: 'password', label: 'Password' }).action, 'skip');
  is('hidden is skipped', mapOne({ type: 'hidden', name: 'job_ref' }).action, 'skip');

  for (const name of ['csrf_token', 'authenticityToken', '__RequestVerificationToken', 'xsrf', 'form_nonce']) {
    is(`${name} is skipped as a token`, mapOne({ name, label: 'x' }).rule, 'security_token');
  }

  for (const label of ['Enter the captcha', 'reCAPTCHA response', 'Are you human?', 'hCaptcha']) {
    is(`"${label}" is skipped as a CAPTCHA`, mapOne({ label }).rule, 'captcha');
  }

  for (const label of [
    'Expected salary',
    'Desired compensation',
    'Expected CTC',
    'Hourly rate',
    'What pay do you expect?',
  ]) {
    is(`"${label}" is skipped as salary`, mapOne({ label }).rule, 'salary');
  }

  // "Payment method" and "PayPal email" are not salary questions. An
  // over-broad /pay/ would catch them.
  const paypal = mapOne({ label: 'PayPal email' });
  truthy('"PayPal email" is not treated as a salary field', paypal.rule !== 'salary', paypal.rule);

  is('submit button is not a field', mapOne({ type: 'submit', label: 'Send' }).action, 'skip');
  is('checkbox is never ticked', mapOne({ type: 'checkbox', label: 'Accept terms' }).action, 'skip');
}

function testFieldMapping() {
  console.log('\n── REQ-13.3: mapping, with confidence and a reason ──');

  const first = mapOne({ label: 'First name' });
  is('first name maps', first.value, 'Abdul');
  is('first name is high confidence', first.confidence, 'high');
  truthy('first name carries a reason', first.reason.length > 10, first.reason);

  is('last name maps to the LAST word', mapOne({ label: 'Last name' }).value, 'Khan');
  is('full name maps whole', mapOne({ label: 'Full name' }).value, PROFILE.full_name);
  is('bare "Name" maps whole', mapOne({ label: 'Name' }).value, PROFILE.full_name);
  is('email maps', mapOne({ label: 'Email address' }).value, PROFILE.email);
  is('phone maps', mapOne({ label: 'Phone number' }).value, PROFILE.phone);
  is('mobile maps to phone', mapOne({ label: 'Mobile' }).value, PROFILE.phone);
  is('linkedin maps', mapOne({ label: 'LinkedIn profile' }).value, PROFILE.linkedin_url);
  is('github maps', mapOne({ label: 'GitHub' }).value, PROFILE.github_url);
  is('portfolio maps', mapOne({ label: 'Portfolio website' }).value, PROFILE.portfolio_url);
  is('city maps to location', mapOne({ label: 'Current city' }).value, PROFILE.location);
  is('skills map', mapOne({ label: 'Key skills' }).value, 'React, Node.js, PostgreSQL');
  is('cover letter maps', mapOne({ tag: 'textarea', type: 'textarea', label: 'Cover letter' }).value, CTX.coverLetter);

  // Name splitting edge cases.
  is('one-word name: first', policy.splitName('Madonna').first, 'Madonna');
  is('one-word name: last is empty', policy.splitName('Madonna').last, '');
  is('three-word name: last is the final word', policy.splitName('Abdul Wajid Khan').last, 'Khan');
  is('empty name gives empty parts', policy.splitName('').first, '');

  // Label beats name attribute, because a visible label describes the field.
  const labelled = mapOne({ label: 'Email address', name: 'f_7a' });
  is('a visible label is used over a minified name', labelled.rule, 'email');

  // aria-label is used when there is no label.
  is('aria-label is used', mapOne({ ariaLabel: 'Your phone' }).rule, 'phone');
  is('placeholder is used', mapOne({ placeholder: 'your.name@company.com' }).rule, 'email');
}

function testNegativeMatches() {
  console.log('\n── REQ-13.3: the fields that must NOT be filled ──');

  // These are the real-world failures: a field whose label contains the
  // right word but means something else entirely.
  const traps = [
    ['Company name', 'full_name'],
    ['Your current company name', 'full_name'],
    ['Employer name', 'full_name'],
    ['Recruiter email', 'email'],
    ['Referrer email', 'email'],
    ['Reference phone number', 'phone'],
    ['Emergency contact number', 'phone'],
    ['Confirm email', 'email'],
    ['Re-enter email address', 'email'],
    ['Username', 'full_name'],
    ['File name', 'full_name'],
    ['Company website', 'portfolio'],
    ['Emergency contact name', 'full_name'],
    ['Spouse name', 'full_name'],
  ];
  for (const [label, wrongRule] of traps) {
    const m = mapOne({ label });
    const wrong = m.action === 'fill' && m.rule === wrongRule;
    wrong
      ? bad(`"${label}" must not be filled as ${wrongRule}`, `got value "${m.value}"`)
      : ok(`"${label}" is not filled as ${wrongRule}`);
  }

  // Fields Meridian has no data for are skipped with an honest reason,
  // never guessed.
  const yoe = mapOne({ label: 'Years of experience' });
  is('years of experience is skipped', yoe.action, 'skip');
  truthy('...and says it will not guess', /guess|does not store/i.test(yoe.reason), yoe.reason);

  const notice = mapOne({ label: 'Notice period' });
  is('notice period is skipped', notice.action, 'skip');

  const middle = mapOne({ label: 'Middle name' });
  is('middle name is skipped', middle.action, 'skip');
}

function testEmptyProfile() {
  console.log('\n── An empty profile skips rather than filling blanks ──');

  const empty = { profile: { full_name: '', email: '' }, skills: [], coverLetter: '' };
  const fields = [
    field({ label: 'Full name' }),
    field({ label: 'Email' }),
    field({ label: 'LinkedIn' }),
    field({ tag: 'textarea', type: 'textarea', label: 'Cover letter' }),
    field({ label: 'Key skills' }),
  ];
  const mapped = policy.mapFields(fields, empty);

  for (const m of mapped) {
    is(`"${m.label}" with no data is skipped`, m.action, 'skip');
  }
  truthy(
    'the LinkedIn skip names the Profile page',
    /Profile page/.test(mapped[2].reason),
    mapped[2].reason
  );
  truthy(
    'the cover-letter skip explains no document was chosen',
    /no document/i.test(mapped[3].reason),
    mapped[3].reason
  );
}

function testSelectHandling() {
  console.log('\n── <select> is matched to its own options, never typed into ──');

  const sel = policy.mapFields(
    [field({ tag: 'select', type: 'select', label: 'Current city', options: ['Lahore', 'Karachi, Pakistan', 'Dubai'] })],
    CTX
  )[0];
  is('an exact option match is selected', sel.action, 'select');
  is('...with the option text', sel.value, 'Karachi, Pakistan');

  const noMatch = policy.mapFields(
    [field({ tag: 'select', type: 'select', label: 'Current city', options: ['Tokyo', 'Berlin'] })],
    CTX
  )[0];
  is('no matching option means skip, not a typed value', noMatch.action, 'skip');
  truthy('...and says why', /match/i.test(noMatch.reason), noMatch.reason);

  is('matchOption is case-insensitive', policy.matchOption(['Karachi'], 'karachi'), 'Karachi');
  is('matchOption handles substrings', policy.matchOption(['Karachi, Sindh'], 'Karachi'), 'Karachi, Sindh');
  is('matchOption returns null on no match', policy.matchOption(['Tokyo'], 'Karachi'), null);
  is('matchOption on an empty list is null', policy.matchOption([], 'x'), null);
}

/**
 * Four rules that the first run of this suite proved wrong. Each of these
 * would have mis-filled a real form, so each keeps a test of its own.
 */
function testRegressions() {
  console.log('\n── Regressions from the first run of this suite ──');

  // 1. "city" with no word boundary matched inside "authentiCITYtoken", so
  //    a CSRF field was classified as the user's city.
  const camel = mapOne({ name: 'authenticityToken', label: 'x' });
  is('camelCase authenticityToken is a security token', camel.rule, 'security_token');
  is('...and is not mistaken for the city', camel.action, 'skip');

  for (const word of ['Maximum capacity', 'Electricity provider', 'Authenticity check', 'Simplicity rating']) {
    const m = mapOne({ label: word });
    truthy(`"${word}" is not treated as a city`, m.rule !== 'location', `got ${m.rule} = "${m.value}"`);
  }
  for (const word of ['Downtown office?', 'Hometown']) {
    const m = mapOne({ label: word });
    truthy(`"${word}" is not matched by a bare "town"`, m.rule !== 'location' || /\btown\b/.test(word.toLowerCase()), `got ${m.rule}`);
  }
  is('"Current city" still maps', mapOne({ label: 'Current city' }).rule, 'location');

  // 2. The salary rule needed "pay" and "expect" adjacent.
  for (const label of ['What pay do you expect?', 'What rate would you require?', 'Pay you are asking for']) {
    is(`"${label}" is skipped as salary`, mapOne({ label }).rule, 'salary');
  }

  // 3. haystackFor() turns "Re-enter" into "re enter", so a `not` pattern
  //    written as "re-?enter" could never fire.
  for (const label of ['Re-enter email address', 'Retype email', 'Confirm email address', 'Repeat your email']) {
    const m = mapOne({ label });
    truthy(`"${label}" is NOT filled with the email`, m.action !== 'fill', `got value "${m.value}"`);
  }
  is('"Email address" itself still maps', mapOne({ label: 'Email address' }).rule, 'email');

  // 4. A field whose only clue is an email-shaped placeholder.
  is('an email-shaped placeholder is recognised',
    mapOne({ placeholder: 'your.name@company.com' }).rule, 'email');

  // 5. A deliberately-refused field used to report "could not tell what this
  //    is", which is false: Meridian recognised it and refused it on purpose.
  const referrer = mapOne({ label: 'Referrer email (if any)' });
  is('a vetoed field is attributed to the veto, not to "unknown"', referrer.rule, 'not_email');
  truthy("...and says it is someone else's address",
    /someone else/i.test(referrer.reason), referrer.reason);

  const employer = mapOne({ label: 'Current employer name' });
  is('a vetoed name field is attributed too', employer.rule, 'not_full_name');
  truthy('...and does not claim confusion',
    !/could not tell/i.test(employer.reason), employer.reason);

  // 6. A tick box used to fall through to "could not tell" whenever its label
  //    matched no rule — which is every terms checkbox ever written.
  const terms = mapOne({ type: 'checkbox', label: 'I accept the terms and conditions' });
  is('a terms checkbox is skipped as a choice', terms.rule, 'choice');
  truthy('...and says Meridian will not agree on your behalf',
    /never agrees to terms/i.test(terms.reason), terms.reason);
  truthy('...and does not claim confusion',
    !/could not tell/i.test(terms.reason), terms.reason);

  const radio = mapOne({ type: 'radio', label: 'Do you require sponsorship?' });
  is('a radio is skipped as a choice too', radio.rule, 'choice');

  // A genuinely unrecognisable field still says so honestly.
  const unknown = mapOne({ label: 'Widget frobnication level' });
  is('an unrecognisable field is still "unknown"', unknown.rule, 'unknown');
  is('...and the recruiter guard still wins',
    mapOne({ label: 'Recruiter', placeholder: 'hr@acme.com' }).action, 'skip');
  is('...even when the guard word is only in the label',
    mapOne({ label: 'Recruiter email', placeholder: 'hr@acme.com' }).action, 'skip');
  // The word that vetoed the rule came from the example address itself.
  is('a company.com placeholder does not veto the email rule',
    mapOne({ placeholder: 'your.name@company.com' }).rule, 'email');
  is('"Company email" is still refused',
    mapOne({ label: 'Company email' }).action, 'skip');
}

function testSummary() {
  console.log('\n── The confirmation summary ──');

  const mapped = policy.mapFields(
    [
      field({ label: 'First name', required: true }),
      field({ label: 'Email', required: true }),
      field({ type: 'file', label: 'CV', required: true }),
      field({ label: 'Expected salary', required: true }),
      field({ label: 'Something unknowable' }),
    ],
    CTX
  );
  const s = policy.summarise(mapped);
  is('counts all fields', s.total, 5);
  is('counts fills', s.fill, 2);
  is('counts skips', s.skip, 3);
  // The CV and the salary are both required AND skipped — exactly what the
  // user must be warned about before they submit.
  is('counts required fields it skipped', s.required_skipped, 2);
}

// ═══════════════════════════════════════════════════════════════════════
// PART 2 — Routes and the real browser.
// ═══════════════════════════════════════════════════════════════════════

async function startFormServer() {
  try {
    const res = await fetch(`${FORM_BASE}/__submissions`);
    if (res.ok) return 'already running';
  } catch { /* not running */ }

  formServer = spawn('node', [path.join(__dirname, 'test_form_server.js'), String(FORM_PORT)], {
    stdio: 'ignore',
    detached: false,
  });
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const res = await fetch(`${FORM_BASE}/__submissions`);
      if (res.ok) return 'started';
    } catch { /* keep waiting */ }
  }
  return null;
}

/** A job row pointing at the local test form. */
async function makeJob(url, title = 'Senior React Developer') {
  createdJobUrls.push(url);
  const { rows } = await db.query(
    `INSERT INTO jobs (title, company, location, description, job_url, source)
     VALUES ($1, 'Acme Test Ltd', 'Karachi', 'We need React and Node.', $2, 'test')
     ON CONFLICT (job_url) DO UPDATE SET title = EXCLUDED.title
     RETURNING job_id`,
    [title, url]
  );
  return rows[0].job_id;
}

/** A processed, active resume so the pre-condition is met. */
async function makeResume(userId) {
  const { rows } = await db.query(
    `INSERT INTO resumes (user_id, file_path, original_name, raw_text, extracted_skills, status, is_active)
     VALUES ($1, '/tmp/test.pdf', 'test_cv.pdf', $2, $3, 'processed', TRUE)
     RETURNING resume_id`,
    [
      userId,
      'Abdul Wajid Khan. React developer. Node.js, PostgreSQL, Docker.',
      JSON.stringify(['React', 'Node.js', 'PostgreSQL']),
    ]
  );
  return rows[0].resume_id;
}

/**
 * A three-word name is used on purpose: it exercises the real splitName path
 * (first word, last word, middle discarded) through the browser rather than
 * only in the unit tests above.
 */
const BROWSER_PROFILE_NAME = 'Abdul Wajid Khan';

async function fillProfile(userId) {
  await db.query(
    `UPDATE users SET full_name = $7, phone = $2, location = $3, linkedin_url = $4,
            github_url = $5, portfolio_url = $6
      WHERE user_id = $1`,
    [
      userId,
      '+92 300 1234567',
      'Karachi, Pakistan',
      'https://linkedin.com/in/wajid',
      'https://github.com/wajid',
      'https://wajid.dev',
      BROWSER_PROFILE_NAME,
    ]
  );
}

async function testRoutes(user, otherUser) {
  console.log('\n── Routes: authentication and validation ──');

  const noAuth = await api('POST', '/auto-apply/scan', { body: { jobId: 1 } });
  is('scan without a token is 401', noAuth.status, 401);

  const noAuthStatus = await api('GET', '/auto-apply/status');
  is('status without a token is 401', noAuthStatus.status, 401);

  const bl = await api('GET', '/auto-apply/blocked-domains', { token: user.token });
  is('blocked-domains returns 200', bl.status, 200);
  truthy('...and includes linkedin.com', (bl.data?.domains || []).includes('linkedin.com'));

  const chk = await api('POST', '/auto-apply/check', {
    token: user.token,
    body: { url: 'https://www.linkedin.com/jobs/1' },
  });
  is('check refuses linkedin', chk.data?.allowed, false);

  const badId = await api('POST', '/auto-apply/scan', { token: user.token, body: { jobId: 'abc' } });
  is('a non-numeric jobId is 400', badId.status, 400);

  const missing = await api('POST', '/auto-apply/scan', { token: user.token, body: { jobId: 99999999 } });
  is('an unknown jobId is 404', missing.status, 404);

  const noScanId = await api('POST', '/auto-apply/fill', { token: user.token, body: {} });
  is('fill without a scanId is 400', noScanId.status, 400);

  const badScan = await api('POST', '/auto-apply/fill', {
    token: user.token,
    body: { scanId: '00000000-0000-0000-0000-000000000000' },
  });
  is('fill with an unknown scanId is 410', badScan.status, 410);

  const idle = await api('GET', '/auto-apply/status', { token: user.token });
  is('status with no window open', idle.data?.open, false);
}

async function testBlockedJobRoute(user) {
  console.log('\n── REQ-13.2 through the route: no browser is launched ──');

  const jobId = await makeJob('https://www.linkedin.com/jobs/view/999001', 'Blocked Job');
  const started = Date.now();
  const r = await api('POST', '/auto-apply/scan', { token: user.token, body: { jobId } });
  const took = Date.now() - started;

  is('a blocked job is refused with 422', r.status, 422);
  truthy('...with the URL_BLOCKED reason', /linkedin/i.test(r.data?.message || ''), r.data?.message);
  // Launching Chrome takes seconds. A refusal that returns this fast cannot
  // have launched one, which is what "before launching a browser" means.
  truthy(`...in under 2s (took ${took}ms), so no browser started`, took < 2000, `${took}ms`);
}

async function testPreconditions(user) {
  console.log('\n── SRS 4.13.2 pre-conditions ──');

  const jobId = await makeJob(`${FORM_BASE}/`, 'Local Test Form');
  const r = await api('POST', '/auto-apply/scan', { token: user.token, body: { jobId } });
  is('no active resume is refused with 422', r.status, 422);
  truthy('...and says to upload one', /resume/i.test(r.data?.message || ''), r.data?.message);
  return jobId;
}

async function testScanAndFill(user, jobId) {
  console.log('\n── REQ-13.1, 13.3, 13.5, 13.6: the real browser ──');

  await fetch(`${FORM_BASE}/__reset`).catch(() => {});

  const scanRes = await api('POST', '/auto-apply/scan', {
    token: user.token,
    body: { jobId },
    timeout: 120000,
  });

  if (scanRes.status === 503 && /Chrome/i.test(scanRes.data?.message || '')) {
    skip('scan the local form', 'Chrome is not installed on this machine');
    skip('fill the local form', 'Chrome is not installed on this machine');
    skip('the form was not submitted', 'Chrome is not installed on this machine');
    return null;
  }

  if (scanRes.status !== 200) {
    bad('scan the local form', `status ${scanRes.status}: ${scanRes.data?.message}`);
    return null;
  }

  ok('scan the local form');
  const fields = scanRes.data.fields || [];
  truthy(`REQ-13.1: found fields (${fields.length})`, fields.length >= 15, `${fields.length} found`);

  const byLabel = (needle) =>
    fields.find((f) => (f.label || '').toLowerCase().includes(needle.toLowerCase()));

  // REQ-13.1: labels were read from the page, not invented.
  truthy('REQ-13.1: read the "First name" label', Boolean(byLabel('First name')));
  truthy('REQ-13.1: read the "Cover letter" label', Boolean(byLabel('Cover letter')));

  // REQ-13.3: the right values landed on the right fields.
  is('fills first name with the first word', byLabel('First name')?.value, 'Abdul');
  is('fills last name with the LAST word, not the middle one', byLabel('Last name')?.value, 'Khan');
  is('fills email', byLabel('Email address')?.value, user.email);
  is('fills phone', byLabel('Phone number')?.value, '+92 300 1234567');
  is('fills LinkedIn', byLabel('LinkedIn')?.value, 'https://linkedin.com/in/wajid');
  is('fills city', byLabel('Current city')?.value, 'Karachi, Pakistan');

  // REQ-13.4 on the real page.
  is('skips the CV upload', byLabel('Upload your CV')?.action, 'skip');
  is('skips expected salary', byLabel('Expected salary')?.action, 'skip');
  is('skips the captcha', byLabel('captcha')?.action, 'skip');
  is('skips the applicant password', byLabel('Create a password')?.action, 'skip');

  const hidden = fields.filter((f) => f.type === 'hidden');
  truthy(`skips all ${hidden.length} hidden fields`, hidden.length > 0 && hidden.every((f) => f.action === 'skip'));

  // The traps.
  const company = byLabel('current company name');
  truthy('does NOT put the candidate name in "current company name"', company?.action === 'skip', JSON.stringify(company));
  const referrer = byLabel('Referrer email');
  truthy('does NOT put the candidate email in "Referrer email"', referrer?.action === 'skip', JSON.stringify(referrer));

  // ── Fill ──
  const fillRes = await api('POST', '/auto-apply/fill', {
    token: user.token,
    body: { scanId: scanRes.data.scan_id },
    timeout: 180000,
  });

  if (fillRes.status !== 200) {
    bad('fill the local form', `status ${fillRes.status}: ${fillRes.data?.message}`);
    return null;
  }
  ok('fill the local form');

  is('REQ-13.6: reports submitted = false', fillRes.data.submitted, false);
  truthy(`REQ-13.5: filled fields (${fillRes.data.filled?.length})`, (fillRes.data.filled || []).length >= 8);
  is('REQ-13.6: the window is open', fillRes.data.status, 'open');
  truthy('REQ-13.6: it stays open for ~10 minutes', fillRes.data.closes_in_seconds >= 300, `${fillRes.data.closes_in_seconds}s`);

  // THE CENTRAL ASSERTION. The page tried twice to submit itself. If either
  // got through, the server has a submission recorded.
  const subs = await (await fetch(`${FORM_BASE}/__submissions`)).json();
  is('REQ-13.6: the form was NOT submitted', subs.count, 0);
  truthy(
    `REQ-13.6: the page's own submit attempts were blocked (${fillRes.data.blocked_submissions})`,
    fillRes.data.blocked_submissions > 0,
    'the trap did not fire at all, so this did not prove anything'
  );

  // REQ-15.1 sibling: filling raises a notification.
  const notes = await api('GET', '/notifications', { token: user.token });
  const autoNote = (notes.data?.items || []).find((n) => n.type === 'auto_apply');
  truthy('filling creates a notification', Boolean(autoNote), JSON.stringify(notes.data?.items?.slice(0, 2)));

  // A second fill while one is open is refused.
  const second = await api('POST', '/auto-apply/fill', {
    token: user.token,
    body: { scanId: scanRes.data.scan_id },
  });
  is('a second fill while one is open is 409', second.status, 409);

  const st = await api('GET', '/auto-apply/status', { token: user.token });
  is('status reports the open window', st.data?.open, true);

  const closed = await api('DELETE', '/auto-apply/session', { token: user.token });
  is('the window can be closed early', closed.data?.open, false);

  return scanRes.data.scan_id;
}

async function testScanOwnership(user, otherUser, scanId) {
  console.log('\n── A scan belongs to the user who made it ──');
  if (!scanId) {
    skip('another user cannot use your scan', 'no scan was produced (Chrome missing)');
    return;
  }
  const r = await api('POST', '/auto-apply/fill', { token: otherUser.token, body: { scanId } });
  truthy('another user cannot fill your scan', r.status === 403 || r.status === 410, `status ${r.status}`);
}

async function testNoFormPage(user) {
  console.log('\n── A page with no form says so ──');
  const jobId = await makeJob(`${FORM_BASE}/empty`, 'Page With No Form');
  const r = await api('POST', '/auto-apply/scan', { token: user.token, body: { jobId }, timeout: 120000 });
  if (r.status === 503 && /Chrome/i.test(r.data?.message || '')) {
    skip('a page with no form is 422', 'Chrome is not installed');
    return;
  }
  is('a page with no form is 422', r.status, 422);
  truthy('...and explains why', /form/i.test(r.data?.message || ''), r.data?.message);
}

// ═══════════════════════════════════════════════════════════════════════
// PART 3 — Junni (SRS 4.14)
// ═══════════════════════════════════════════════════════════════════════

async function testJunni(user) {
  console.log('\n── REQ-14.x: Junni ──');

  const noAuth = await api('POST', '/junni/ask', { body: { question: 'hi' } });
  is('ask without a token is 401', noAuth.status, 401);

  const empty = await api('POST', '/junni/ask', { token: user.token, body: { question: '   ' } });
  is('an empty question is 400', empty.status, 400);

  const tooLong = await api('POST', '/junni/ask', {
    token: user.token,
    body: { question: 'x'.repeat(2000) },
  });
  is('an over-long question is 400', tooLong.status, 400);

  const r = await api('POST', '/junni/ask', {
    token: user.token,
    body: { question: 'What skills are on my resume?', history: [] },
    timeout: 180000,
  });

  if (r.status === 503) {
    skip('Junni answers', 'the AI service is not running');
    skip('Junni reports which context it used', 'the AI service is not running');
    return;
  }
  if (r.status !== 200) {
    // REQ-14.3's sibling rule, and the one that matters most here: whatever
    // goes wrong, it must not be a 401, or the frontend logs the user out.
    is('a provider failure is NOT reported as 401', r.status === 401, false);
    skip('Junni answers', `AI unavailable (status ${r.status}: ${r.data?.message})`);
    return;
  }

  ok('Junni answers');
  truthy('the reply is not empty', (r.data.reply || '').length > 0);
  truthy('REQ-14.2: it reports which context it used', Boolean(r.data.context_used), JSON.stringify(r.data));
  is('...and saw the profile', r.data.context_used?.profile, true);
  is('...and saw the resume', r.data.context_used?.resume, true);

  // REQ-14.4 — history is accepted and capped.
  const withHistory = await api('POST', '/junni/ask', {
    token: user.token,
    body: {
      question: 'And what am I missing?',
      history: Array.from({ length: 25 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i}`,
      })),
    },
    timeout: 180000,
  });
  truthy('REQ-14.4: over-long history is accepted, not rejected', withHistory.status === 200, `status ${withHistory.status}`);
}

async function testJunniIsolation(user, otherUser) {
  console.log('\n── REQ-14.2 + SRS 5.3: Junni sees only its own user ──');

  // The context builder is in Python, so this is asserted at the SQL level
  // the endpoint uses: the other user has no resume, so their context must
  // show none even though this user does.
  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS n FROM resumes WHERE user_id = $1 AND is_active = TRUE',
    [otherUser.userId]
  );
  is('the second user genuinely has no active resume', rows[0].n, 0);

  const r = await api('POST', '/junni/ask', {
    token: otherUser.token,
    body: { question: 'What is on my resume?' },
    timeout: 180000,
  });
  if (r.status !== 200) {
    skip('Junni reports no resume for a user without one', `AI unavailable (${r.status})`);
    return;
  }
  is('Junni reports no resume for a user without one', r.data.context_used?.resume, false);
  is('...and no matches', r.data.context_used?.matches, 0);
}

// ═══════════════════════════════════════════════════════════════════════

async function cleanup() {
  for (const url of createdJobUrls) {
    await db.query('DELETE FROM jobs WHERE job_url = $1', [url]).catch(() => {});
  }
  for (const email of createdEmails) {
    await db.query('DELETE FROM users WHERE LOWER(email) = LOWER($1)', [email]).catch(() => {});
    await db.query('DELETE FROM email_otps WHERE LOWER(email) = LOWER($1)', [email]).catch(() => {});
  }
}

async function main() {
  console.log('='.repeat(62));
  console.log('  Module 9 — Auto-Apply and Junni');
  console.log('='.repeat(62));

  // Part 1 needs nothing running.
  testBlockedDomains();
  testUrlGuards();
  testSkipRules();
  testFieldMapping();
  testNegativeMatches();
  testEmptyProfile();
  testSelectHandling();
  testSummary();
  testRegressions();

  let serverUp = false;
  try {
    const res = await fetch(`http://localhost:${PORT}/api/health`);
    serverUp = res.ok;
  } catch { serverUp = false; }

  if (!serverUp) {
    console.log(`\n  The backend is not running on port ${PORT}.`);
    console.log('  Parts 2 and 3 were skipped. Start it with: npm run dev\n');
  } else {
    const formState = await startFormServer();
    if (!formState) {
      console.log(`\n  The test form server could not start on ${FORM_PORT}. Browser tests skipped.\n`);
    }

    const user = await makeUser('autoapply');
    const otherUser = await makeUser('autoapply_other');
    await fillProfile(user.userId);

    await testRoutes(user, otherUser);
    await testBlockedJobRoute(user);
    const jobId = await testPreconditions(user);

    await makeResume(user.userId);

    let scanId = null;
    if (formState) {
      scanId = await testScanAndFill(user, jobId);
      await testScanOwnership(user, otherUser, scanId);
      await testNoFormPage(user);
    } else {
      skip('browser scan and fill', 'the test form server is not running');
    }

    await testJunni(user);
    await testJunniIsolation(user, otherUser);

    await cleanup();
  }

  console.log('\n' + '='.repeat(62));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(62) + '\n');

  if (formServer) formServer.kill();
  await db.pool.end().catch(() => {});
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\n  Test run crashed:', err);
  if (formServer) formServer.kill();
  await cleanup().catch(() => {});
  await db.pool.end().catch(() => {});
  process.exit(1);
});
