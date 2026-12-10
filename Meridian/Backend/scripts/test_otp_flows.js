/**
 * End-to-end test for the auth and OTP flows.
 *
 *   node scripts/test_otp_flows.js
 *
 * WHY THE OLD VERSION WAS MISLEADING
 *
 * The previous test called authService directly and read the OTP straight out
 * of the database, so it passed with flying colours while email delivery was
 * completely broken — which is exactly the bug it should have caught. It also
 * sent mail to testuser_<timestamp>@example.com, an address no mail server
 * will ever accept.
 *
 * This version drives the real HTTP API, and separates two things the old test
 * conflated:
 *
 *   - Does the OTP *logic* work?  (verified by reading the code from the DB,
 *     the same shortcut as before, but now explicitly labelled as a shortcut)
 *   - Does the OTP *email* work?  (verified separately: with
 *     MAIL_TRANSPORT=console it reports SKIPPED rather than passing silently)
 *
 * It also tests the security properties the old test did not cover at all:
 * brute-force locking, user enumeration, and cross-user access.
 *
 * Start the backend first, in another terminal:  npm run dev
 */

require('dotenv').config();
const db = require('../config/db');

const BASE = `http://localhost:${process.env.PORT || 5000}/api`;
const PASSWORD = 'TestPassword123';
const NEW_PASSWORD = 'NewPassword456';

let passed = 0;
let failed = 0;
let skipped = 0;

function ok(name, detail = '') {
  passed += 1;
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

function bad(name, detail = '') {
  failed += 1;
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
}

function skip(name, why) {
  skipped += 1;
  console.log(`  SKIP  ${name} — ${why}`);
}

async function post(path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  return { status: res.status, data };
}

async function get(path, token) {
  const res = await fetch(`${BASE}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, data };
}

/**
 * Reads the OTP from the database.
 *
 * This is a TEST SHORTCUT, not a verification that email works. Whether the
 * code actually reached an inbox is checked separately in testEmailDelivery().
 */
async function peekOtp(email, purpose) {
  const { rows } = await db.query(
    `SELECT otp_code FROM email_otps
      WHERE LOWER(email) = LOWER($1) AND purpose = $2
      ORDER BY created_at DESC LIMIT 1`,
    [email, purpose]
  );
  return rows[0]?.otp_code || null;
}

async function cleanup(email) {
  await db.query('DELETE FROM email_otps WHERE LOWER(email) = LOWER($1)', [email]);
  await db.query('DELETE FROM users WHERE LOWER(email) = LOWER($1)', [email]);
}

// ── Tests ───────────────────────────────────────────────────────────────

async function testValidation() {
  console.log('\n[1] Input validation (REQ-1.2)');

  const email = `v_${Date.now()}@example.com`;

  let r = await post('/auth/signup-otp', {
    full_name: 'Bad Email',
    email: 'not-an-email',
    password: PASSWORD,
  });
  r.status === 400
    ? ok('malformed email rejected', r.data.message)
    : bad('malformed email rejected', `got ${r.status}`);

  r = await post('/auth/signup-otp', { full_name: 'Weak', email, password: 'abc' });
  r.status === 400
    ? ok('short password rejected', r.data.message)
    : bad('short password rejected', `got ${r.status}`);

  r = await post('/auth/signup-otp', { full_name: 'NoDigit', email, password: 'onlyletters' });
  r.status === 400
    ? ok('password with no digit rejected', r.data.message)
    : bad('password with no digit rejected', `got ${r.status}`);

  r = await post('/auth/verify-signup-otp', { email, otp: '12ab56' });
  r.status === 400
    ? ok('non-numeric OTP rejected', r.data.message)
    : bad('non-numeric OTP rejected', `got ${r.status}`);
}

async function testSignupAndLogin(email) {
  console.log('\n[2] Signup, verification and login');

  let r = await post('/auth/signup-otp', { full_name: 'Test User', email, password: PASSWORD });
  if (r.status !== 200) {
    bad('request signup OTP', `${r.status}: ${r.data.message}`);
    return null;
  }
  ok('request signup OTP');

  // No account should exist until the code is verified.
  const { rows } = await db.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)', [email]);
  rows.length === 0
    ? ok('no account created before verification')
    : bad('no account created before verification', 'user row already exists');

  const otp = await peekOtp(email, 'SIGNUP');
  if (!otp) {
    bad('OTP stored in database');
    return null;
  }
  ok('OTP stored in database');

  r = await post('/auth/verify-signup-otp', { email, otp });
  if (r.status !== 201) {
    bad('verify signup OTP', `${r.status}: ${r.data.message}`);
    return null;
  }
  ok('verify signup OTP', `user_id=${r.data.user.user_id}`);

  'password_hash' in r.data.user
    ? bad('password hash not returned', 'hash present in response')
    : ok('password hash not returned');

  r = await post('/auth/login', { email, password: PASSWORD });
  r.status === 200 && r.data.token
    ? ok('login with correct password')
    : bad('login with correct password', `${r.status}: ${r.data.message}`);

  const token = r.data.token;

  r = await post('/auth/login', { email, password: 'WrongPassword123' });
  r.status === 401
    ? ok('login rejected with wrong password')
    : bad('login rejected with wrong password', `got ${r.status}`);

  return token;
}

async function testBruteForceLock() {
  console.log('\n[3] OTP brute-force protection');

  const email = `bf_${Date.now()}@example.com`;
  const max = Number(process.env.OTP_MAX_ATTEMPTS || 5);

  await post('/auth/signup-otp', { full_name: 'Brute Force', email, password: PASSWORD });

  let lockedAt = null;
  for (let i = 1; i <= max + 1; i += 1) {
    const r = await post('/auth/verify-signup-otp', { email, otp: '000000' });
    if (r.status === 429 && lockedAt === null) lockedAt = i;
  }

  lockedAt !== null && lockedAt <= max
    ? ok('code locks after repeated failures', `locked on attempt ${lockedAt} of ${max}`)
    : bad('code locks after repeated failures', 'never locked');

  const remaining = await peekOtp(email, 'SIGNUP');
  remaining === null
    ? ok('locked code destroyed')
    : bad('locked code destroyed', 'OTP row still present');

  await cleanup(email);
}

async function testEnumeration(registeredEmail) {
  console.log('\n[4] User enumeration (forgot password)');

  const a = await post('/auth/forgot-password-otp', { email: registeredEmail });
  const b = await post('/auth/forgot-password-otp', { email: `nobody_${Date.now()}@example.com` });

  if (a.status === b.status) {
    ok('same status for registered and unregistered', `both ${a.status}`);
  } else {
    bad('same status for registered and unregistered', `${a.status} vs ${b.status}`);
  }

  // Compare the shape of the message, not the address embedded in it.
  const strip = (m) => String(m || '').replace(/\S+@\S+/, 'EMAIL');
  strip(a.data.message) === strip(b.data.message)
    ? ok('same message for registered and unregistered')
    : bad('same message for registered and unregistered', `"${a.data.message}" vs "${b.data.message}"`);
}

async function testPasswordReset(email) {
  console.log('\n[5] Password reset');

  // Clear the cooldown so the test is not throttled by its own earlier call.
  await db.query('DELETE FROM email_otps WHERE LOWER(email) = LOWER($1)', [email]);

  let r = await post('/auth/forgot-password-otp', { email });
  r.status === 200 ? ok('request reset code') : bad('request reset code', `got ${r.status}`);

  const otp = await peekOtp(email, 'FORGOT_PASSWORD');
  if (!otp) {
    bad('reset OTP stored');
    return;
  }
  ok('reset OTP stored');

  r = await post('/auth/verify-forgot-password-otp', { email, otp, new_password: NEW_PASSWORD });
  r.status === 200 ? ok('reset password') : bad('reset password', `${r.status}: ${r.data.message}`);

  r = await post('/auth/login', { email, password: NEW_PASSWORD });
  r.status === 200 ? ok('login with new password') : bad('login with new password', `got ${r.status}`);

  r = await post('/auth/login', { email, password: PASSWORD });
  r.status === 401
    ? ok('old password no longer works')
    : bad('old password no longer works', `got ${r.status}`);

  r = await post('/auth/verify-forgot-password-otp', { email, otp, new_password: 'Another123' });
  r.status >= 400
    ? ok('used reset code cannot be replayed')
    : bad('used reset code cannot be replayed', `got ${r.status}`);
}

async function testProtectedRoutes(token) {
  console.log('\n[6] Route protection (REQ-2.5)');

  for (const path of ['/users/profile', '/users/dashboard', '/resume']) {
    const r = await get(path);
    r.status === 401
      ? ok(`${path} requires a token`)
      : bad(`${path} requires a token`, `got ${r.status}`);
  }

  const r = await get('/users/profile', token);
  r.status === 200
    ? ok('/users/profile works with a valid token')
    : bad('/users/profile works with a valid token', `got ${r.status}`);

  const bogus = await get('/users/profile', 'not.a.real.token');
  bogus.status === 401
    ? ok('invalid token rejected')
    : bad('invalid token rejected', `got ${bogus.status}`);

  // The old public static mount that exposed every user's resume.
  const res = await fetch(`http://localhost:${process.env.PORT || 5000}/uploads/`);
  res.status === 404
    ? ok('public /uploads mount is gone')
    : bad('public /uploads mount is gone', `got ${res.status}`);
}

function testEmailDelivery() {
  console.log('\n[7] Email delivery');

  const mode = (process.env.MAIL_TRANSPORT || 'console').toLowerCase();

  if (mode !== 'smtp') {
    skip(
      'OTP email actually delivered',
      `MAIL_TRANSPORT=${mode}, so codes print to the terminal. ` +
        'Set MAIL_TRANSPORT=smtp and run "node scripts/test_smtp.js" to test real delivery'
    );
    return;
  }

  if (!process.env.SMTP_HOST) {
    bad('SMTP configured', 'MAIL_TRANSPORT=smtp but SMTP_HOST is empty');
    return;
  }

  skip(
    'OTP email actually delivered',
    'cannot be asserted from here — run "node scripts/test_smtp.js" and check the inbox'
  );
}

// ── Runner ──────────────────────────────────────────────────────────────

async function run() {
  console.log('='.repeat(62));
  console.log('  Meridian auth and OTP end-to-end tests');
  console.log('='.repeat(62));

  try {
    await fetch(`${BASE}/health`);
  } catch {
    console.error(`\n  Cannot reach ${BASE}. Start the backend first:  npm run dev\n`);
    await db.pool.end();
    process.exit(1);
  }

  const email = `e2e_${Date.now()}@example.com`;

  try {
    await testValidation();
    const token = await testSignupAndLogin(email);
    await testBruteForceLock();
    await testEnumeration(email);
    await testPasswordReset(email);
    if (token) await testProtectedRoutes(token);
    testEmailDelivery();
  } catch (err) {
    bad('test run', err.message);
    console.error(err);
  } finally {
    await cleanup(email);
  }

  console.log('\n' + '='.repeat(62));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(62) + '\n');

  if (failed > 0) {
    console.log('  Note: the OTP request limit is 5 per hour per email address.');
    console.log('  Re-running these tests repeatedly can trip it. Restart the');
    console.log('  backend to clear the in-memory counters.\n');
  }

  await db.pool.end();
  process.exit(failed > 0 ? 1 : 0);
}

run();
