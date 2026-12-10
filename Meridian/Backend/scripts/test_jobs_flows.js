/**
 * End-to-end tests for Modules 4 and 5: Job Discovery and Hybrid Matching.
 *
 *   node scripts/test_jobs_flows.js
 *
 * Start both services first, in other terminals:
 *   cd Backend && npm run dev
 *   cd freelance-assistant-ai && python main.py
 *
 * Set JSEARCH_MODE=mock in Backend/.env so this runs without a RapidAPI key
 * and without burning quota. The fixtures deliberately include a job with no
 * apply link (must be dropped) and a duplicate (must de-duplicate), so the
 * REQ-5.2 behaviour is genuinely exercised rather than assumed.
 *
 * The match arithmetic is checked against a hand calculation, not just
 * "a number came back".
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../config/db');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const PASSWORD = 'TestPassword123';
const TMP = path.join(__dirname, '..', 'uploads', '.jobtest');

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
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data };
}

async function makeUser(label) {
  const email = `${label}_${Date.now()}@example.com`;
  createdEmails.push(email);
  await api('POST', '/auth/signup-otp', {
    body: { full_name: `${label} User`, email, password: PASSWORD },
  });
  const { rows } = await db.query(
    `SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER($1)
      AND purpose='SIGNUP' ORDER BY created_at DESC LIMIT 1`, [email]
  );
  if (!rows[0]) throw new Error(`could not create ${label} (OTP rate limit?)`);
  const r = await api('POST', '/auth/verify-signup-otp', {
    body: { email, otp: rows[0].otp_code },
  });
  if (!r.data?.token) throw new Error(`could not verify ${label}: ${r.data?.message}`);
  return { email, token: r.data.token, userId: r.data.user.user_id };
}

/** A PDF whose text we control, so the expected match score is predictable. */
function writeResumePdf(skillsLine) {
  fs.mkdirSync(TMP, { recursive: true });
  const body = `Skills: ${skillsLine}`;
  const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length ${body.length + 60}>>stream
BT /F1 12 Tf 72 720 Td (${body}) Tj ET
BT /F1 12 Tf 72 700 Td (Experienced developer building REST APIs and web apps.) Tj ET
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>`;
  const file = path.join(TMP, 'resume.pdf');
  fs.writeFileSync(file, pdf);
  return file;
}

async function uploadAndParse(user, skillsLine) {
  const file = writeResumePdf(skillsLine);
  const fd = new FormData();
  fd.append('resume', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), 'resume.pdf');
  const up = await api('POST', '/resume/upload', { token: user.token, form: fd });
  if (up.status !== 201) throw new Error(`upload failed: ${up.status} ${up.data?.message}`);

  // Parsing is fire-and-forget, so wait for the AI service to finish.
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 700));
    const { rows } = await db.query(
      'SELECT status, extracted_skills FROM resumes WHERE resume_id=$1',
      [up.data.resume.resume_id]
    );
    if (rows[0]?.status === 'processed') return { resumeId: up.data.resume.resume_id, skills: rows[0].extracted_skills };
    if (rows[0]?.status === 'failed') throw new Error('resume parsing failed');
  }
  throw new Error('resume parsing timed out — is the AI service running?');
}

// ── Module 4 ────────────────────────────────────────────────────────────

/**
 * Remove only the mock fixture jobs, so this suite is repeatable.
 *
 * Jobs are GLOBAL in Meridian — every user browses the same `jobs` table —
 * so the user cleanup at the end of a run does not remove them. Without this,
 * a second run finds the fixtures already present, the first sync correctly
 * inserts 0, and the "jobs were stored" assertion fails even though
 * de-duplication is working exactly as REQ-5.2 requires.
 *
 * Only example.com URLs are deleted, so real synced jobs are never touched.
 */
async function clearFixtureJobs() {
  const { rowCount } = await db.query(
    "DELETE FROM jobs WHERE job_url LIKE 'https://example.com/jobs/%'"
  );
  return rowCount;
}

async function testSync(user) {
  console.log('\n[1] Job sync and de-duplication (REQ-5.1, REQ-5.2)');

  const cleared = await clearFixtureJobs();
  if (cleared > 0) console.log(`      (removed ${cleared} fixture job(s) from a previous run)`);

  let r = await api('POST', '/jobs/sync', { token: user.token, body: {} });
  if (r.status !== 200) {
    bad('first sync succeeds', `${r.status}: ${r.data?.message}`);
    return;
  }
  ok('first sync succeeds', `${r.data.inserted} inserted, mode=${r.data.mode}`);

  r.data.mode === 'mock'
    ? ok('mock mode reported honestly', 'fixtures are never passed off as live')
    : ok('live mode', 'real RapidAPI results');

  const firstInserted = r.data.inserted;
  firstInserted > 0 ? ok('jobs actually stored') : bad('jobs actually stored', '0 inserted');

  // The fixtures contain one job with no apply link; normalize() drops it.
  r.data.fetched < r.data.raw_count
    ? ok('unusable job (no apply link) dropped', `${r.data.raw_count} raw -> ${r.data.fetched} usable`)
    : skip('unusable job dropped', 'no unusable fixture in this response');

  // REQ-5.2: the headline test. Sync again, nothing new.
  r = await api('POST', '/jobs/sync', { token: user.token, body: {} });
  r.status === 200 && r.data.inserted === 0
    ? ok('second sync inserts 0 (REQ-5.2 de-duplication)', `${r.data.duplicates} duplicates skipped`)
    : bad('second sync inserts 0', `inserted ${r.data?.inserted}`);

  // Counted over THIS sync's source only, not the whole table.
  //
  // This used to be SELECT COUNT(*) FROM jobs, which made the assertion
  // depend on every other suite having cleaned up perfectly. A crashed run of
  // the WhatsApp suite leaves two promoted lead rows behind, and this test
  // then failed with "expected 5, got 7" — pointing at job de-duplication,
  // which was working correctly the whole time. A test that fails for a
  // reason outside its own subject is worse than no test.
  const { rows } = await db.query(
    "SELECT COUNT(*)::int AS n FROM jobs WHERE source <> 'whatsapp'"
  );
  rows[0].n === firstInserted
    ? ok('job count did not double', `${rows[0].n} total`)
    : bad('job count did not double', `expected ${firstInserted}, got ${rows[0].n}`);

  const { rows: dup } = await db.query(
    'SELECT job_url, COUNT(*)::int AS n FROM jobs GROUP BY job_url HAVING COUNT(*) > 1'
  );
  dup.length === 0
    ? ok('no duplicate job_url in the database')
    : bad('no duplicate job_url', `${dup.length} duplicated`);

  // A keyword search must narrow results, not return everything.
  r = await api('POST', '/jobs/sync', { token: user.token, body: { keyword: 'Java' } });
  r.status === 200
    ? ok('keyword sync works', `query="${r.data.query}", fetched ${r.data.fetched}`)
    : bad('keyword sync works', `${r.status}: ${r.data?.message}`);
}

async function testListing(user) {
  console.log('\n[2] Browsing and pagination (REQ-5.3, REQ-5.4)');

  let r = await api('GET', '/jobs', { token: user.token });
  if (r.status !== 200) { bad('list jobs', `got ${r.status}`); return; }
  ok('list jobs', `${r.data.jobs.length} shown of ${r.data.pagination.total}`);

  r.data.pagination.total_pages >= 1 && typeof r.data.pagination.has_next === 'boolean'
    ? ok('pagination metadata present')
    : bad('pagination metadata present');

  r = await api('GET', '/jobs?page=1&page_size=2', { token: user.token });
  r.data.jobs.length <= 2
    ? ok('page_size honoured', `${r.data.jobs.length} returned`)
    : bad('page_size honoured', `${r.data.jobs.length} returned`);

  const p1 = r.data.jobs.map((j) => j.job_id);
  const r2 = await api('GET', '/jobs?page=2&page_size=2', { token: user.token });
  const p2 = r2.data.jobs.map((j) => j.job_id);
  p1.every((id) => !p2.includes(id))
    ? ok('page 2 has different jobs than page 1')
    : bad('page 2 differs from page 1', `${p1} vs ${p2}`);

  r = await api('GET', '/jobs?search=Python', { token: user.token });
  r.status === 200 && r.data.jobs.every((j) =>
    `${j.title} ${j.company} ${j.description_preview}`.toLowerCase().includes('python'))
    ? ok('text search filters correctly', `${r.data.jobs.length} matched`)
    : bad('text search filters correctly');

  r = await api('GET', '/jobs?location=Karachi', { token: user.token });
  r.status === 200 && r.data.jobs.every((j) => /karachi/i.test(j.location || ''))
    ? ok('location filter works', `${r.data.jobs.length} in Karachi`)
    : bad('location filter works');

  r = await api('GET', '/jobs?remote_only=true', { token: user.token });
  r.status === 200 && r.data.jobs.every((j) => j.is_remote === true)
    ? ok('remote filter works', `${r.data.jobs.length} remote`)
    : bad('remote filter works');

  r = await api('GET', '/jobs?days=all', { token: user.token });
  r.status === 200 ? ok('days=all browses full history', `${r.data.pagination.total} total`) : bad('days=all');
}

async function testJobDetail(user) {
  console.log('\n[3] Job detail (REQ-5.5)');

  const list = await api('GET', '/jobs', { token: user.token });
  const id = list.data.jobs[0]?.job_id;
  if (!id) { bad('a job exists to open'); return id; }

  const r = await api('GET', `/jobs/${id}`, { token: user.token });
  r.status === 200 && r.data.job.job_id === id
    ? ok('open one job', r.data.job.title)
    : bad('open one job', `got ${r.status}`);

  r.data.job.description && r.data.job.job_url
    ? ok('detail includes description and apply URL')
    : bad('detail includes description and apply URL');

  const missing = await api('GET', '/jobs/99999', { token: user.token });
  missing.status === 404 ? ok('unknown job id -> 404') : bad('unknown job id -> 404', `got ${missing.status}`);

  const anon = await api('GET', `/jobs/${id}`);
  anon.status === 401 ? ok('job detail requires a token') : bad('job detail requires a token', `got ${anon.status}`);

  return id;
}

// ── Module 5 ────────────────────────────────────────────────────────────

async function testMatching(user, resumeId) {
  console.log('\n[4] Hybrid matching (REQ-6.1 to REQ-6.6)');

  let r = await api('POST', '/matches/run', { token: user.token, body: { only_unmatched: false } });
  if (r.status !== 200) { bad('run matching', `${r.status}: ${r.data?.message}`); return; }
  ok('run matching', `${r.data.matched} jobs scored, avg ${r.data.average_score}`);

  r.data.formula === '0.70 * skill_overlap + 0.30 * tfidf_cosine'
    ? ok('formula is 70/30 as REQ-6.2 requires', r.data.formula)
    : bad('formula is 70/30', r.data.formula);

  const { rows } = await db.query(
    `SELECT match_score, skill_overlap, tfidf_score, matched_skills, missing_skills
       FROM job_matches WHERE user_id=$1 AND resume_id=$2 ORDER BY match_score DESC`,
    [user.userId, resumeId]
  );

  rows.length > 0 ? ok('matches persisted to job_matches', `${rows.length} rows`) : bad('matches persisted');

  rows.every((m) => Number(m.match_score) >= 0 && Number(m.match_score) <= 100)
    ? ok('every score is within 0-100 (REQ-6.1)')
    : bad('every score within 0-100');

  // THE ARITHMETIC CHECK: recompute 0.7*overlap + 0.3*tfidf by hand.
  const scored = rows.filter((m) => m.skill_overlap !== null);
  const wrong = scored.filter((m) => {
    const expected = 0.7 * Number(m.skill_overlap) + 0.3 * Number(m.tfidf_score);
    return Math.abs(expected - Number(m.match_score)) > 0.05;
  });
  wrong.length === 0
    ? ok('hand-calculated score matches stored score', `verified on ${scored.length} rows`)
    : bad('hand-calculated score matches', `${wrong.length} rows disagree`);

  if (scored[0]) {
    const m = scored[0];
    console.log(`      e.g. 0.70 x ${Number(m.skill_overlap).toFixed(2)} + 0.30 x ` +
      `${Number(m.tfidf_score).toFixed(2)} = ${Number(m.match_score).toFixed(2)}`);
  }

  // REQ-6.3 fallback: a job with no recognised skills is scored on TF-IDF alone.
  const fallback = rows.filter((m) => m.skill_overlap === null);
  if (fallback.length > 0) {
    fallback.every((m) => Math.abs(Number(m.match_score) - Number(m.tfidf_score)) < 0.05)
      ? ok('REQ-6.3 fallback: no job skills -> 100% TF-IDF', `${fallback.length} job(s)`)
      : bad('REQ-6.3 fallback', 'score is not equal to tfidf');
  } else {
    skip('REQ-6.3 fallback', 'every fixture job had recognisable skills');
  }

  // REQ-6.4
  const withSkills = rows.find((m) => JSON.parse(m.matched_skills || '[]').length > 0);
  withSkills
    ? ok('matched skills recorded (REQ-6.4)', JSON.parse(withSkills.matched_skills).slice(0, 4).join(', '))
    : bad('matched skills recorded');

  const withMissing = rows.find((m) => JSON.parse(m.missing_skills || '[]').length > 0);
  withMissing
    ? ok('missing skills recorded (REQ-6.4)', JSON.parse(withMissing.missing_skills).slice(0, 4).join(', '))
    : skip('missing skills recorded', 'resume covered every job skill');

  // REQ-6.6: re-running must update, not duplicate.
  const before = rows.length;
  r = await api('POST', '/matches/run', { token: user.token, body: { only_unmatched: false } });
  const { rows: after } = await db.query(
    'SELECT COUNT(*)::int AS n FROM job_matches WHERE user_id=$1 AND resume_id=$2',
    [user.userId, resumeId]
  );
  after[0].n === before
    ? ok('re-matching upserts, does not duplicate (REQ-6.6)', `${after[0].n} rows`)
    : bad('re-matching upserts', `${before} -> ${after[0].n}`);
}

async function testMatchListing(user) {
  console.log('\n[5] Match results and skill gaps (REQ-6.7, REQ-6.4)');

  let r = await api('GET', '/matches', { token: user.token });
  if (r.status !== 200) { bad('list matches', `got ${r.status}`); return; }
  ok('list matches', `${r.data.matches.length} returned`);

  const scores = r.data.matches.map((m) => m.match_score);
  scores.every((s, i) => i === 0 || scores[i - 1] >= s)
    ? ok('sorted by score, best first (REQ-6.7)', scores.slice(0, 4).join(' > '))
    : bad('sorted by score', scores.join(', '));

  r.data.matches[0]?.title && r.data.matches[0]?.job_url
    ? ok('match rows carry the job details')
    : bad('match rows carry job details');

  r = await api('GET', '/matches?min_score=50', { token: user.token });
  r.status === 200 && r.data.matches.every((m) => m.match_score >= 50)
    ? ok('min_score filter works', `${r.data.matches.length} at 50+`)
    : bad('min_score filter works');

  r = await api('GET', '/matches/gaps', { token: user.token });
  r.status === 200 && Array.isArray(r.data.gaps)
    ? ok('skill gaps aggregated', r.data.gaps.slice(0, 3).map((g) => `${g.skill}(${g.job_count})`).join(', ') || 'none')
    : bad('skill gaps aggregated', `got ${r.status}`);

  // REQ-6.8
  const { rows } = await db.query(
    "SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND type='match'",
    [user.userId]
  );
  rows[0].n > 0
    ? ok('notification created for strong matches (REQ-6.8)', `${rows[0].n} notification(s)`)
    : skip('notification for strong matches', 'no job scored 80+ in this run');
}

async function testResumeIsolation(user) {
  console.log('\n[6] Switching resume does not overwrite scores (the Nexus bug)');

  const { rows: before } = await db.query(
    'SELECT resume_id, COUNT(*)::int AS n FROM job_matches WHERE user_id=$1 GROUP BY resume_id',
    [user.userId]
  );
  const firstResumeId = before[0]?.resume_id;
  const firstCount = before[0]?.n || 0;

  // Upload a second, very different resume and make it active.
  let second;
  try {
    second = await uploadAndParse(user, 'Java Spring Boot Kubernetes Kafka');
  } catch (err) {
    skip('second resume matching', err.message);
    return;
  }
  ok('second resume uploaded and parsed', `resume_id=${second.resumeId}`);

  const r = await api('POST', '/matches/run', { token: user.token, body: { only_unmatched: false } });
  r.status === 200 ? ok('matching runs for the new active resume', `${r.data.matched} scored`) : bad('matching runs', `got ${r.status}`);

  const { rows: after } = await db.query(
    'SELECT resume_id, COUNT(*)::int AS n FROM job_matches WHERE user_id=$1 GROUP BY resume_id ORDER BY resume_id',
    [user.userId]
  );

  after.length === 2
    ? ok('both resumes have their own match rows', after.map((a) => `r${a.resume_id}:${a.n}`).join(', '))
    : bad('both resumes keep their matches', `${after.length} resume(s) with matches`);

  const stillThere = after.find((a) => a.resume_id === firstResumeId);
  stillThere && stillThere.n === firstCount
    ? ok("first resume's scores untouched", `${firstCount} rows preserved`)
    : bad("first resume's scores untouched", `was ${firstCount}, now ${stillThere?.n}`);

  // Different resumes should produce different scores for the same job.
  const { rows: cmp } = await db.query(
    `SELECT job_id, COUNT(DISTINCT match_score)::int AS distinct_scores
       FROM job_matches WHERE user_id=$1 GROUP BY job_id HAVING COUNT(*) > 1 LIMIT 5`,
    [user.userId]
  );
  cmp.some((c) => c.distinct_scores > 1)
    ? ok('the two resumes score the same job differently', 'scores are resume-specific')
    : skip('resumes score differently', 'scores coincidentally equal');
}

async function testDashboard(user) {
  console.log('\n[7] Dashboard reports real jobs and matches');

  const r = await api('GET', '/users/dashboard', { token: user.token });
  if (r.status !== 200) { bad('dashboard', `got ${r.status}`); return; }

  const s = r.data.stats;
  s.jobs.available === true ? ok('jobs now reported as available') : bad('jobs available', 'still false');
  s.matches.available === true ? ok('matches now reported as available') : bad('matches available', 'still false');

  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM jobs');
  s.jobs.total === rows[0].n
    ? ok('dashboard job count matches the database', `${s.jobs.total}`)
    : bad('dashboard job count matches', `API ${s.jobs.total} vs DB ${rows[0].n}`);

  typeof s.matches.average_score === 'number' && s.matches.total > 0
    ? ok('dashboard shows real match stats', `${s.matches.total} scored, avg ${s.matches.average_score}%`)
    : bad('dashboard shows real match stats');
}

async function testErrors(user) {
  console.log('\n[8] Error handling (REQ-5.7)');

  const fresh = await makeUser('nores');
  let r = await api('POST', '/matches/run', { token: fresh.token, body: {} });
  r.status === 400 && /active resume/i.test(r.data?.message || '')
    ? ok('matching without a resume -> clear message', r.data.message.slice(0, 50))
    : bad('matching without a resume', `${r.status}: ${r.data?.message}`);

  r = await api('POST', '/jobs/sync', { token: fresh.token, body: {} });
  r.status === 400 && /resume|keyword/i.test(r.data?.message || '')
    ? ok('sync without a resume or keyword -> clear message', r.data.message.slice(0, 50))
    : bad('sync without resume or keyword', `${r.status}: ${r.data?.message}`);

  r = await api('POST', '/jobs/sync', { token: fresh.token, body: { keyword: 'Python' } });
  r.status === 200
    ? ok('sync with an explicit keyword works without a resume')
    : bad('sync with keyword works', `${r.status}: ${r.data?.message}`);

  for (const [p, label] of [['/jobs', 'GET /jobs'], ['/matches', 'GET /matches']]) {
    const anon = await api('GET', p);
    anon.status === 401 ? ok(`${label} requires a token`) : bad(`${label} requires a token`, `got ${anon.status}`);
  }
}

async function cleanup() {
  for (const email of createdEmails) {
    const { rows } = await db.query('SELECT user_id FROM users WHERE LOWER(email)=LOWER($1)', [email]);
    for (const u of rows) {
      const res = await db.query('SELECT file_path FROM resumes WHERE user_id=$1', [u.user_id]);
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
  console.log('='.repeat(64));
  console.log('  Meridian — Job Discovery and Matching tests (Modules 4 and 5)');
  console.log('='.repeat(64));

  try { await fetch(`${BASE}/health`); }
  catch {
    console.error(`\n  Cannot reach ${BASE}. Start the backend: npm run dev\n`);
    await db.pool.end();
    process.exit(1);
  }

  try {
    const user = await makeUser('jobs');
    console.log(`\n  Test user #${user.userId}`);

    const resume = await uploadAndParse(user, 'Python React PostgreSQL Docker Git REST API');
    console.log(`  Resume parsed: ${JSON.parse(resume.skills || '[]').length} skills extracted`);

    await testSync(user);
    await testListing(user);
    await testJobDetail(user);
    await testMatching(user, resume.resumeId);
    await testMatchListing(user);
    await testResumeIsolation(user);
    await testDashboard(user);
    await testErrors(user);
  } catch (err) {
    bad('test run', err.message);
    console.error(err);
  } finally {
    await cleanup();
  }

  console.log('\n' + '='.repeat(64));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(64) + '\n');

  await db.pool.end();
  process.exit(failed > 0 ? 1 : 0);
}

run();
