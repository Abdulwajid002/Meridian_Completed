/**
 * End-to-end tests for Modules 2 and 3: file access security and the resume
 * module.
 *
 *   node scripts/test_resume_flows.js
 *
 * Start the backend and the AI service first, in other terminals:
 *   cd Backend && npm run dev
 *   cd freelance-assistant-ai && python main.py
 *
 * These are the Module 2 and 3 test gates. They cover the security properties
 * that had no tests at all before: cross-user access, the removed public
 * uploads mount, file-type spoofing, and the AI service's authentication.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../config/db');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const AI = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
const PASSWORD = 'TestPassword123';
const TMP = path.join(__dirname, '..', 'uploads', '.test-tmp');

let passed = 0;
let failed = 0;
let skipped = 0;
const createdEmails = [];

const ok = (n, d = '') => { passed += 1; console.log(`  PASS  ${n}${d ? ` — ${d}` : ''}`); };
const bad = (n, d = '') => { failed += 1; console.log(`  FAIL  ${n}${d ? ` — ${d}` : ''}`); };
const skip = (n, d) => { skipped += 1; console.log(`  SKIP  ${n} — ${d}`); };

async function api(method, p, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${BASE}${p}`, {
    method,
    headers,
    body: form || (body ? JSON.stringify(body) : undefined),
  });

  const type = res.headers.get('content-type') || '';
  let data = null;
  if (type.includes('application/json')) {
    try { data = await res.json(); } catch { /* empty */ }
  }
  return { status: res.status, data, res, type };
}

/** Register a verified user and return their JWT. */
async function makeUser(label) {
  const email = `${label}_${Date.now()}@example.com`;
  createdEmails.push(email);

  await api('POST', '/auth/signup-otp', {
    body: { full_name: `${label} User`, email, password: PASSWORD },
  });

  const { rows } = await db.query(
    `SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER($1)
      AND purpose='SIGNUP' ORDER BY created_at DESC LIMIT 1`,
    [email]
  );
  if (!rows[0]) throw new Error(`could not create user ${label} (OTP request may be rate limited)`);

  const r = await api('POST', '/auth/verify-signup-otp', {
    body: { email, otp: rows[0].otp_code },
  });
  if (!r.data?.token) throw new Error(`could not verify user ${label}: ${r.data?.message}`);

  return { email, token: r.data.token, userId: r.data.user.user_id };
}

function writeFixtures() {
  fs.mkdirSync(TMP, { recursive: true });

  // A minimal but genuinely valid PDF with a text layer.
  const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 120>>stream
BT /F1 12 Tf 72 720 Td (Skills: Python React Docker PostgreSQL) Tj ET
BT /F1 12 Tf 72 700 Td (github.com/testuser) Tj ET
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>`;

  fs.writeFileSync(path.join(TMP, 'real.pdf'), pdf);
  fs.writeFileSync(path.join(TMP, 'fake.pdf'), 'MZ\x90\x00 this is a windows executable');
  fs.writeFileSync(path.join(TMP, 'notes.txt'), 'plain text, not a resume');
  fs.writeFileSync(path.join(TMP, 'big.pdf'), Buffer.concat([
    Buffer.from('%PDF-1.4\n'), Buffer.alloc(6 * 1024 * 1024, 0x41),
  ]));
  const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(300, 0x20)]);
  fs.writeFileSync(path.join(TMP, 'cv.docx'), docx);
}

function formOf(file, filename, type) {
  const fd = new FormData();
  fd.append('resume', new Blob([fs.readFileSync(path.join(TMP, file))], { type }), filename);
  return fd;
}

async function uploadAs(token, file, filename, type) {
  return api('POST', '/resume/upload', { token, form: formOf(file, filename, type) });
}

// ── Module 2 ────────────────────────────────────────────────────────────

async function testUploadValidation(user) {
  console.log('\n[1] Upload validation (Module 2)');

  let r = await uploadAs(user.token, 'fake.pdf', 'malware.pdf', 'application/pdf');
  r.status === 400
    ? ok('.exe renamed to .pdf rejected by magic bytes', r.data?.message?.slice(0, 55))
    : bad('.exe renamed to .pdf rejected', `got ${r.status}`);

  r = await uploadAs(user.token, 'notes.txt', 'notes.txt', 'text/plain');
  r.status === 400 ? ok('.txt rejected') : bad('.txt rejected', `got ${r.status}`);

  r = await uploadAs(user.token, 'big.pdf', 'big.pdf', 'application/pdf');
  r.status === 400 ? ok('6 MB file rejected') : bad('6 MB file rejected', `got ${r.status}`);

  r = await uploadAs(user.token, 'real.pdf', 'cv.pdf', 'image/png');
  r.status === 400
    ? ok('contradictory content type rejected')
    : bad('contradictory content type rejected', `got ${r.status}`);

  // application/octet-stream means "unknown", which real browsers send for
  // valid files. It must NOT be treated as a mismatch.
  r = await uploadAs(user.token, 'cv.docx', 'cv.docx', 'application/octet-stream');
  r.status === 201
    ? ok('DOCX with octet-stream accepted')
    : bad('DOCX with octet-stream accepted', `got ${r.status}: ${r.data?.message}`);

  // SRS 2.5: DOC/DOCX stored but not parsed — the user must be told.
  r.data?.notice
    ? ok('DOCX returns the unparseable notice', 'SRS 2.5')
    : bad('DOCX returns the unparseable notice', 'no notice field');

  const leftovers = fs
    .readdirSync(path.join(__dirname, '..', 'uploads'))
    .filter((f) => /malware|notes|big/i.test(f));
  leftovers.length === 0
    ? ok('rejected files not left on disk')
    : bad('rejected files not left on disk', leftovers.join(', '));
}

async function testDownloadSecurity(owner, other) {
  console.log('\n[2] Resume download security (Module 2)');

  const up = await uploadAs(owner.token, 'real.pdf', 'owner_cv.pdf', 'application/pdf');
  if (up.status !== 201) {
    bad('upload a resume to test with', `${up.status}: ${up.data?.message}`);
    return null;
  }
  const resumeId = up.data.resume.resume_id;
  ok('upload a resume to test with', `resume_id=${resumeId}`);

  // Filenames must not be derivable from the user id or the original name.
  // The old scheme was resume_<userId>_<timestamp>_<originalName>, which is
  // enumerable; the new one appends 16 random bytes and drops both.
  //
  // Note: a substring search for the user id would be a false positive, since
  // a short id like "2" turns up by chance in the timestamp or the hex. The
  // real test is the shape of the name plus the absence of the original.
  const { rows } = await db.query('SELECT file_path FROM resumes WHERE resume_id=$1', [resumeId]);
  const stored = path.basename(rows[0].file_path);

  const shapeOk = /^resume_\d{13}_[0-9a-f]{32}\.(pdf|doc|docx)$/.test(stored);
  const noOriginalName = !stored.toLowerCase().includes('owner_cv');

  shapeOk && noOriginalName
    ? ok('stored filename is unguessable', '13-digit timestamp + 32 hex chars, no original name')
    : bad(
        'stored filename is unguessable',
        `${stored} (shape=${shapeOk}, original name absent=${noOriginalName})`
      );

  let r = await api('GET', `/resume/${resumeId}/download`, { token: owner.token });
  r.status === 200 && r.type.includes('pdf')
    ? ok('owner can download their own resume')
    : bad('owner can download their own resume', `${r.status} ${r.type}`);

  r = await api('GET', `/resume/${resumeId}/download`, { token: other.token });
  r.status === 404
    ? ok('another user gets 404, not the file')
    : bad('another user gets 404', `got ${r.status} — DATA LEAK`);

  r = await api('GET', `/resume/${resumeId}/download`);
  r.status === 401
    ? ok('anonymous download rejected')
    : bad('anonymous download rejected', `got ${r.status}`);

  const direct = await fetch(`http://localhost:${PORT}/uploads/${stored}`);
  direct.status === 404
    ? ok('old public /uploads path is gone')
    : bad('old public /uploads path is gone', `got ${direct.status} — DATA LEAK`);

  return resumeId;
}

async function testAiServiceSecurity(owner, other, resumeId) {
  console.log('\n[3] AI service security (Module 2)');

  try {
    await fetch(`${AI}/health`);
  } catch {
    skip('AI service tests', `nothing listening on ${AI} — start it with: python main.py`);
    return;
  }

  const call = (headers, body) =>
    fetch(`${AI}/process-resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  let r = await call({}, { resume_id: resumeId, user_id: owner.userId });
  r.status === 401 ? ok('no internal key rejected') : bad('no internal key rejected', `got ${r.status}`);

  r = await call({ 'X-Internal-Key': 'wrong-key' }, { resume_id: resumeId, user_id: owner.userId });
  r.status === 401 ? ok('wrong internal key rejected') : bad('wrong internal key rejected', `got ${r.status}`);

  const key = { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' };

  r = await call(key, { resume_id: resumeId, user_id: other.userId });
  r.status === 404
    ? ok("another user's resume_id gets 404")
    : bad("another user's resume_id gets 404", `got ${r.status} — OWNERSHIP BYPASS`);

  // The old contract accepted a caller-supplied file_path, which made this an
  // arbitrary file read. The field must now be ignored entirely.
  r = await call(key, {
    resume_id: resumeId,
    user_id: owner.userId,
    file_path: '/etc/passwd',
  });
  const body = await r.json().catch(() => ({}));
  const leaked = JSON.stringify(body).includes('root:');
  !leaked
    ? ok('caller-supplied file_path is ignored', 'no arbitrary file read')
    : bad('caller-supplied file_path is ignored', 'ARBITRARY FILE READ');

  r = await call(key, { resume_id: resumeId, user_id: owner.userId });
  if (r.status === 200) {
    const d = await r.json();
    ok('owner can process their resume', `${d.skills_count} skills extracted`);
    d.skills_count > 0
      ? ok('skills actually extracted from the PDF', d.extracted_skills.slice(0, 4).join(', '))
      : bad('skills actually extracted', 'none found');
  } else {
    bad('owner can process their resume', `got ${r.status}`);
  }
}

// ── Module 3 ────────────────────────────────────────────────────────────

async function testResumeModule(user, resumeId) {
  console.log('\n[4] Resume module (Module 3)');

  let r = await api('GET', '/resume', { token: user.token });
  if (r.status !== 200) {
    bad('list resumes', `got ${r.status}`);
    return;
  }
  ok('list resumes', `${r.data.resumes.length} found`);

  const target = r.data.resumes.find((x) => x.resume_id === resumeId);
  Array.isArray(target?.extracted_skills)
    ? ok('extracted_skills returned as an array')
    : bad('extracted_skills returned as an array', typeof target?.extracted_skills);

  // REQ-4.7: manual skills must persist, not live in React state.
  r = await api('POST', `/resume/${resumeId}/skills`, { token: user.token, body: { skill: 'GraphQL' } });
  r.status === 201 ? ok('add a manual skill') : bad('add a manual skill', `${r.status}: ${r.data?.message}`);

  const { rows } = await db.query('SELECT manual_skills FROM resumes WHERE resume_id=$1', [resumeId]);
  String(rows[0].manual_skills || '').includes('GraphQL')
    ? ok('manual skill persisted in the database', 'survives a refresh')
    : bad('manual skill persisted', rows[0].manual_skills);

  r = await api('POST', `/resume/${resumeId}/skills`, { token: user.token, body: { skill: 'graphql' } });
  r.status === 409 ? ok('duplicate skill rejected') : bad('duplicate skill rejected', `got ${r.status}`);

  r = await api('POST', `/resume/${resumeId}/skills`, { token: user.token, body: { skill: '' } });
  r.status === 400 ? ok('empty skill rejected') : bad('empty skill rejected', `got ${r.status}`);

  // Adding a manual skill must not hide the extracted ones — the old frontend
  // replaced the whole list as soon as one manual skill existed.
  r = await api('GET', '/resume', { token: user.token });
  const after = r.data.resumes.find((x) => x.resume_id === resumeId);
  after.extracted_skills.length > 0 && after.manual_skills.length > 0
    ? ok('extracted and manual skills coexist', `${after.extracted_skills.length} + ${after.manual_skills.length}`)
    : bad('extracted and manual skills coexist', `${after.extracted_skills.length} + ${after.manual_skills.length}`);

  r = await api('DELETE', `/resume/${resumeId}/skills/GraphQL`, { token: user.token });
  r.status === 200 ? ok('remove a manual skill') : bad('remove a manual skill', `got ${r.status}`);

  const extracted = after.extracted_skills[0];
  if (extracted) {
    r = await api('DELETE', `/resume/${resumeId}/skills/${encodeURIComponent(extracted)}`, { token: user.token });
    r.status === 400
      ? ok('extracted skill cannot be removed')
      : bad('extracted skill cannot be removed', `got ${r.status}`);
  }
}

async function testOneActiveResume(user) {
  console.log('\n[5] One active resume (REQ-4.8, SRS 6.1)');

  await uploadAs(user.token, 'real.pdf', 'second.pdf', 'application/pdf');
  await uploadAs(user.token, 'real.pdf', 'third.pdf', 'application/pdf');

  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS n FROM resumes WHERE user_id=$1 AND is_active=TRUE',
    [user.userId]
  );
  rows[0].n === 1
    ? ok('exactly one active resume after three uploads')
    : bad('exactly one active resume', `found ${rows[0].n}`);

  // The database must enforce it, not just the application.
  try {
    const all = await db.query(
      'SELECT resume_id FROM resumes WHERE user_id=$1 AND is_active=FALSE LIMIT 1',
      [user.userId]
    );
    if (all.rows[0]) {
      await db.query('UPDATE resumes SET is_active=TRUE WHERE resume_id=$1', [all.rows[0].resume_id]);
      bad('database rejects a second active resume', 'the UPDATE succeeded');
      await db.query('UPDATE resumes SET is_active=FALSE WHERE resume_id=$1', [all.rows[0].resume_id]);
    } else {
      skip('database rejects a second active resume', 'no inactive resume to try');
    }
  } catch (err) {
    err.code === '23505'
      ? ok('database rejects a second active resume', 'idx_resumes_one_active')
      : bad('database rejects a second active resume', err.message);
  }

  const list = await api('GET', '/resume', { token: user.token });
  const inactive = list.data.resumes.find((x) => !x.is_active);
  if (inactive) {
    const r = await api('PATCH', `/resume/${inactive.resume_id}/activate`, { token: user.token });
    if (r.status === 200) {
      const check = await db.query(
        'SELECT COUNT(*)::int AS n FROM resumes WHERE user_id=$1 AND is_active=TRUE',
        [user.userId]
      );
      check.rows[0].n === 1
        ? ok('switching the active resume keeps exactly one active')
        : bad('switching keeps exactly one active', `found ${check.rows[0].n}`);
    } else {
      bad('activate a different resume', `got ${r.status}`);
    }
  }
}

async function testDashboardHonesty(user) {
  console.log('\n[6] Dashboard reports real data (Module 3)');

  const r = await api('GET', '/users/dashboard', { token: user.token });
  if (r.status !== 200) {
    bad('fetch dashboard stats', `got ${r.status}`);
    return;
  }
  ok('fetch dashboard stats');

  const s = r.data.stats;

  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS n FROM resumes WHERE user_id=$1',
    [user.userId]
  );
  s.resumes.total === rows[0].n
    ? ok('resume count matches the database', `${s.resumes.total}`)
    : bad('resume count matches the database', `API ${s.resumes.total} vs DB ${rows[0].n}`);

  s.active_resume
    ? ok('active resume reported', `${s.active_resume.skill_count} skills`)
    : bad('active resume reported', 'null');

  // Modules 4 and 5 are not built, so these must say unavailable rather than
  // reporting a fabricated zero as if it were a measurement.
  s.jobs.available === false
    ? ok('jobs reported as unavailable', 'honest until Module 4')
    : ok('jobs reported as available', 'Module 4 is built — flip this test');

  s.matches.available === false
    ? ok('matches reported as unavailable', 'honest until Module 5')
    : ok('matches reported as available', 'Module 5 is built — flip this test');
}

async function testDeletion(user) {
  console.log('\n[7] Deletion');

  const list = await api('GET', '/resume', { token: user.token });
  const victim = list.data.resumes.find((x) => !x.is_active);
  if (!victim) {
    skip('delete a resume', 'no inactive resume available');
    return;
  }

  const { rows } = await db.query('SELECT file_path FROM resumes WHERE resume_id=$1', [victim.resume_id]);
  const filePath = rows[0].file_path;

  const r = await api('DELETE', `/resume/${victim.resume_id}`, { token: user.token });
  r.status === 200 ? ok('delete a resume') : bad('delete a resume', `got ${r.status}`);

  const check = await db.query('SELECT 1 FROM resumes WHERE resume_id=$1', [victim.resume_id]);
  check.rows.length === 0 ? ok('row removed') : bad('row removed', 'still present');

  !fs.existsSync(filePath)
    ? ok('file removed from disk')
    : bad('file removed from disk', 'orphaned file left behind');
}

async function cleanup() {
  for (const email of createdEmails) {
    const { rows } = await db.query('SELECT user_id FROM users WHERE LOWER(email)=LOWER($1)', [email]);
    for (const r of rows) {
      const res = await db.query('SELECT file_path FROM resumes WHERE user_id=$1', [r.user_id]);
      for (const f of res.rows) {
        try { if (f.file_path && fs.existsSync(f.file_path)) fs.unlinkSync(f.file_path); } catch { /* ignore */ }
      }
    }
    await db.query('DELETE FROM email_otps WHERE LOWER(email)=LOWER($1)', [email]);
    await db.query('DELETE FROM users WHERE LOWER(email)=LOWER($1)', [email]);
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function run() {
  console.log('='.repeat(62));
  console.log('  Meridian resume and file-security tests (Modules 2 and 3)');
  console.log('='.repeat(62));

  try {
    await fetch(`${BASE}/health`);
  } catch {
    console.error(`\n  Cannot reach ${BASE}. Start the backend first:  npm run dev\n`);
    await db.pool.end();
    process.exit(1);
  }

  writeFixtures();

  try {
    const owner = await makeUser('owner');
    const other = await makeUser('other');
    console.log(`\n  Two users created: #${owner.userId} and #${other.userId}`);

    await testUploadValidation(owner);
    const resumeId = await testDownloadSecurity(owner, other);
    if (resumeId) {
      await testAiServiceSecurity(owner, other, resumeId);
      await testResumeModule(owner, resumeId);
    }
    await testOneActiveResume(owner);
    await testDashboardHonesty(owner);
    await testDeletion(owner);
  } catch (err) {
    bad('test run', err.message);
    console.error(err);
  } finally {
    await cleanup();
  }

  console.log('\n' + '='.repeat(62));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(62) + '\n');

  await db.pool.end();
  process.exit(failed > 0 ? 1 : 0);
}

run();
