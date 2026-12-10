/**
 * Tests for Module 10: Notifications (SRS 4.15) and Analytics (SRS 4.16).
 *
 *   node scripts/test_analytics_flows.js
 *
 * Start first:  cd Backend && npm run dev
 *
 * Nothing here needs the AI service or a browser: both features read tables
 * that other modules fill, so the suite inserts its own rows and asserts on
 * what comes back. That makes it the one suite that is fully deterministic.
 */

require('dotenv').config();
const db = require('../config/db');
const notificationService = require('../services/notificationService');
const analyticsService = require('../services/analyticsService');
const { UNAVAILABLE } = require('../controllers/analyticsController');

const PORT = process.env.PORT || 5000;
const BASE = `http://localhost:${PORT}/api`;
const PASSWORD = 'TestPassword123';

let passed = 0;
let failed = 0;
let skipped = 0;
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
// Notifications — SRS 4.15
// ═══════════════════════════════════════════════════════════════════════

async function testNotificationBasics(user) {
  console.log('\n── REQ-15.2: list and unread count ──');

  const noAuth = await api('GET', '/notifications');
  is('listing without a token is 401', noAuth.status, 401);

  const empty = await api('GET', '/notifications', { token: user.token });
  is('a new user gets 200', empty.status, 200);
  is('...with no items', (empty.data.items || []).length, 0);
  is('...and zero unread', empty.data.unread, 0);
  is('...and total 0', empty.data.total, 0);

  await notificationService.create(user.userId, {
    type: 'resume', title: 'Tailored resume ready', message: 'For job #1', link: '/studio',
  });
  await notificationService.create(user.userId, {
    type: 'match', title: '12 jobs scored', message: 'Average 54', link: '/jobs',
  });
  await notificationService.create(user.userId, {
    type: 'email', title: 'Inbox synced', message: '5 new', link: '/inbox',
  });

  const listed = await api('GET', '/notifications', { token: user.token });
  is('three notifications are listed', (listed.data.items || []).length, 3);
  is('unread is 3', listed.data.unread, 3);

  // Newest first, so the sidebar shows what just happened.
  is('newest first', listed.data.items[0].title, 'Inbox synced');

  const count = await api('GET', '/notifications/unread-count', { token: user.token });
  is('the badge endpoint agrees', count.data.unread, 3);
}

async function testMarkRead(user) {
  console.log('\n── REQ-15.3: marking read ──');

  const before = await api('GET', '/notifications', { token: user.token });
  const first = before.data.items[0];

  const marked = await api('PUT', `/notifications/${first.notification_id}/read`, { token: user.token });
  is('marking one returns 200', marked.status, 200);
  is('...the row is now read', marked.data.notification.is_read, true);
  is('...and unread dropped to 2', marked.data.unread, 2);

  // Marking the same one again is harmless, not an error.
  const again = await api('PUT', `/notifications/${first.notification_id}/read`, { token: user.token });
  is('marking an already-read one is still 200', again.status, 200);
  is('...and does not change the count', again.data.unread, 2);

  const unreadOnly = await api('GET', '/notifications?unread=true', { token: user.token });
  is('unread=true filters', (unreadOnly.data.items || []).length, 2);

  const all = await api('PUT', '/notifications/read-all', { token: user.token });
  is('mark-all returns 200', all.status, 200);
  is('...reports how many changed', all.data.marked, 2);
  // SRS 4.15.2 step 3: "sets the unread count to zero".
  is('...and sets unread to zero', all.data.unread, 0);

  const after = await api('GET', '/notifications', { token: user.token });
  is('every item is now read', (after.data.items || []).every((n) => n.is_read), true);
  is('the items are still there', (after.data.items || []).length, 3);

  // Route order: /read-all must not be parsed as an id.
  truthy('"/read-all" was not parsed as an id', all.status === 200, `got ${all.status}`);
}

async function testOwnership(user, otherUser) {
  console.log('\n── REQ-15.4: a user sees only their own ──');

  const mine = await api('GET', '/notifications', { token: user.token });
  const theirs = await api('GET', '/notifications', { token: otherUser.token });

  truthy(`the first user has notifications (${mine.data.items.length})`, mine.data.items.length > 0);
  is('the second user has none', theirs.data.items.length, 0);

  const victimId = mine.data.items[0].notification_id;

  const steal = await api('PUT', `/notifications/${victimId}/read`, { token: otherUser.token });
  is("another user cannot mark someone else's as read", steal.status, 404);

  const del = await api('DELETE', `/notifications/${victimId}`, { token: otherUser.token });
  is("another user cannot delete someone else's", del.status, 404);

  // And the row is untouched.
  const { rows } = await db.query(
    'SELECT user_id FROM notifications WHERE notification_id = $1',
    [victimId]
  );
  is('...the row still belongs to its owner', rows[0]?.user_id, user.userId);
}

async function testNotificationValidation(user) {
  console.log('\n── Notification validation ──');

  const nonNumeric = await api('PUT', '/notifications/abc/read', { token: user.token });
  is('a non-numeric id is 400', nonNumeric.status, 400);

  const missing = await api('PUT', '/notifications/99999999/read', { token: user.token });
  is('an unknown id is 404', missing.status, 404);

  const negative = await api('PUT', '/notifications/-5/read', { token: user.token });
  is('a negative id is 400', negative.status, 400);
}

async function testCreateRobustness(user) {
  console.log('\n── create() never throws, and truncates rather than failing ──');

  // VARCHAR(200). An un-truncated 300-character title would make PostgreSQL
  // reject the insert, turning a courtesy into a logged error.
  const long = await notificationService.create(user.userId, {
    type: 'system',
    title: 'T'.repeat(300),
    message: 'x',
  });
  truthy('a 300-character title is still inserted', Boolean(long), 'insert returned null');
  is('...truncated to 200', long?.title.length, 200);

  const noTitle = await notificationService.create(user.userId, { type: 'system', title: '' });
  is('an empty title is refused, returning null not throwing', noTitle, null);

  const badUser = await notificationService.create(-1, { type: 'system', title: 'x' });
  is('an invalid user id returns null rather than throwing', badUser, null);

  // A database failure must be swallowed too, or a successful tailoring run
  // would fail because of its own notification.
  const realQuery = db.query;
  db.query = async () => { throw new Error('simulated database outage'); };
  let threw = false;
  try {
    const r = await notificationService.create(user.userId, { type: 'system', title: 'during outage' });
    is('a database failure returns null', r, null);
  } catch {
    threw = true;
  } finally {
    db.query = realQuery;
  }
  is('...and does not throw', threw, false);

  await db.query('DELETE FROM notifications WHERE user_id = $1 AND type = $2', [user.userId, 'system']);
}

async function testPagination(user) {
  console.log('\n── Pagination ──');

  for (let i = 0; i < 12; i += 1) {
    await notificationService.create(user.userId, { type: 'system', title: `Bulk ${i}` });
  }

  const p1 = await api('GET', '/notifications?limit=5&page=1', { token: user.token });
  is('page 1 has 5 items', p1.data.items.length, 5);
  truthy('total counts everything', p1.data.total >= 12, `${p1.data.total}`);
  truthy('total_pages is computed', p1.data.total_pages >= 3, `${p1.data.total_pages}`);

  const p2 = await api('GET', '/notifications?limit=5&page=2', { token: user.token });
  is('page 2 has 5 items', p2.data.items.length, 5);

  const overlap = p1.data.items.filter((a) =>
    p2.data.items.some((b) => b.notification_id === a.notification_id)
  );
  is('pages do not overlap', overlap.length, 0);

  const huge = await api('GET', '/notifications?limit=9999', { token: user.token });
  truthy('an absurd limit is capped at 100', huge.data.page_size <= 100, `${huge.data.page_size}`);

  await db.query('DELETE FROM notifications WHERE user_id = $1 AND type = $2', [user.userId, 'system']);
}

// ═══════════════════════════════════════════════════════════════════════
// Analytics — SRS 4.16
// ═══════════════════════════════════════════════════════════════════════

async function makeJob(url, title) {
  createdJobUrls.push(url);
  const { rows } = await db.query(
    `INSERT INTO jobs (title, company, location, description, job_url, source)
     VALUES ($1, 'Analytics Test Co', 'Karachi', 'React Node', $2, 'test')
     ON CONFLICT (job_url) DO UPDATE SET title = EXCLUDED.title
     RETURNING job_id`,
    [title, url]
  );
  return rows[0].job_id;
}

async function seedMatches(user) {
  const { rows } = await db.query(
    `INSERT INTO resumes (user_id, file_path, original_name, raw_text, extracted_skills, status, is_active)
     VALUES ($1, '/tmp/a.pdf', 'analytics_cv.pdf', 'React developer', $2, 'processed', TRUE)
     RETURNING resume_id`,
    [user.userId, JSON.stringify(['React', 'Node.js'])]
  );
  const resumeId = rows[0].resume_id;

  // One score in each band, so every band can be asserted individually.
  const seeds = [
    [10, ['Docker', 'Kubernetes']],
    [30, ['Docker', 'AWS']],
    [50, ['Docker']],
    [70, ['AWS']],
    [90, []],
    [85, ['Kubernetes']],
  ];

  const jobIds = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const jobId = await makeJob(
      `https://analytics.test/job/${user.userId}/${i}`,
      `Analytics Job ${i}`
    );
    jobIds.push(jobId);
    await db.query(
      `INSERT INTO job_matches (user_id, resume_id, job_id, match_score, skill_overlap, tfidf_score, matched_skills, missing_skills)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, resume_id, job_id) DO UPDATE SET match_score = EXCLUDED.match_score`,
      [
        user.userId, resumeId, jobId, seeds[i][0], seeds[i][0], seeds[i][0],
        JSON.stringify(['React']), JSON.stringify(seeds[i][1]),
      ]
    );
  }
  return { resumeId, jobIds };
}

async function testEmptyAnalytics(user) {
  console.log('\n── REQ-16.5: empty states ──');

  const noAuth = await api('GET', '/analytics');
  is('analytics without a token is 401', noAuth.status, 401);

  const r = await api('GET', '/analytics', { token: user.token });
  is('a brand-new user still gets 200, not an error', r.status, 200);
  is('...with no active resume', r.data.active_resume, null);
  is('...score distribution unavailable', r.data.score_distribution.available, false);
  is('...top opportunities unavailable', r.data.top_opportunities.available, false);
  is('...skill gaps unavailable', r.data.skill_gaps.available, false);
  is('...applications unavailable', r.data.applications.available, false);

  truthy('the distribution still has all five bands at zero',
    r.data.score_distribution.bands.length === 5 &&
    r.data.score_distribution.bands.every((b) => b.count === 0));

  truthy('every status appears at zero',
    r.data.applications.by_status.length === 4 &&
    r.data.applications.by_status.every((s) => s.count === 0));

  // REQ-16.5 says "helpful", so each section must say what to do next.
  for (const key of ['score_distribution', 'top_opportunities', 'skill_gaps', 'applications']) {
    truthy(`${key} tells the user what to do next`, Boolean(r.data[key].next_step), JSON.stringify(r.data[key].next_step));
  }
}

async function testDistribution(user) {
  console.log('\n── REQ-16.1: score distribution ──');

  const r = await api('GET', '/analytics', { token: user.token });
  const d = r.data.score_distribution;

  is('distribution is available', d.available, true);
  is('six jobs scored', d.total, 6);
  is('five bands', d.bands.length, 5);

  const band = (label) => d.bands.find((b) => b.label === label);
  is('one in 0–19', band('0–19').count, 1);
  is('one in 20–39', band('20–39').count, 1);
  is('one in 40–59', band('40–59').count, 1);
  is('one in 60–79', band('60–79').count, 1);
  is('two in 80–100', band('80–100').count, 2);

  const sum = d.bands.reduce((a, b) => a + b.count, 0);
  is('the bands add up to the total', sum, d.total);

  is('average is computed', d.average, Math.round((10 + 30 + 50 + 70 + 90 + 85) / 6));
  is('best is the maximum', d.best, 90);

  truthy('percentages are present', d.bands.every((b) => typeof b.percent === 'number'));

  // A band at zero is still returned, or the chart silently lies about the
  // shape of the data.
  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS n FROM job_matches WHERE user_id = $1 AND match_score < 20',
    [user.userId]
  );
  is('...and the database agrees about the lowest band', rows[0].n, 1);
}

async function testTopOpportunities(user) {
  console.log('\n── REQ-16.2: ranked opportunities ──');

  const r = await api('GET', '/analytics', { token: user.token });
  const t = r.data.top_opportunities;

  is('top opportunities are available', t.available, true);
  is('six items', t.items.length, 6);
  is('the highest score is first', t.items[0].match_score, 90);
  is('the lowest is last', t.items[t.items.length - 1].match_score, 10);

  const descending = t.items.every((item, i) =>
    i === 0 || t.items[i - 1].match_score >= item.match_score
  );
  is('strictly descending', descending, true);

  truthy('each carries a title', t.items.every((i) => Boolean(i.title)));
  // The column is `company`, aliased to company_name. If the alias were
  // missing this would be undefined everywhere.
  truthy('each carries a company name', t.items.every((i) => Boolean(i.company_name)), JSON.stringify(t.items[0]));
  truthy('missing_skills parsed to an array', Array.isArray(t.items[0].missing_skills));
  truthy('saved_documents is counted', typeof t.items[0].saved_documents === 'number');

  const limited = await api('GET', '/analytics?top_limit=3', { token: user.token });
  is('top_limit is honoured', limited.data.top_opportunities.items.length, 3);
}

async function testSkillGaps(user) {
  console.log('\n── REQ-16.3: most frequent missing skills ──');

  const r = await api('GET', '/analytics', { token: user.token });
  const g = r.data.skill_gaps;

  is('skill gaps are available', g.available, true);

  // Docker appears in three matches, Kubernetes and AWS in two each.
  const docker = g.gaps.find((x) => x.skill === 'Docker');
  truthy('Docker is counted', Boolean(docker), JSON.stringify(g.gaps));
  is('...across three jobs', docker?.job_count, 3);
  is('...and is ranked first', g.gaps[0].skill, 'Docker');

  const descending = g.gaps.every((x, i) => i === 0 || g.gaps[i - 1].job_count >= x.job_count);
  is('ranked by frequency', descending, true);

  is('total_matches is reported', g.total_matches, 6);
  truthy('each gap carries a percentage', g.gaps.every((x) => typeof x.percent === 'number'));
}

async function testApplicationCounts(user) {
  console.log('\n── REQ-16.4: application counts by status ──');

  const { rows } = await db.query('SELECT job_id FROM jobs WHERE job_url LIKE $1 LIMIT 1', [
    `https://analytics.test/job/${user.userId}/%`,
  ]);
  const jobId = rows[0].job_id;

  // BR-4's four statuses.
  for (const [status, n] of [['draft', 3], ['sent', 2], ['interviewing', 1], ['archived', 1]]) {
    for (let i = 0; i < n; i += 1) {
      await db.query(
        `INSERT INTO proposals (user_id, job_id, proposal_type, proposal_text, status)
         VALUES ($1, $2, 'cover_letter', 'text', $3)`,
        [user.userId, jobId, status]
      );
    }
  }

  const r = await api('GET', '/analytics', { token: user.token });
  const a = r.data.applications;

  is('applications are available', a.available, true);
  is('seven in total', a.total, 7);

  const byStatus = Object.fromEntries(a.by_status.map((s) => [s.status, s.count]));
  is('three drafts', byStatus.draft, 3);
  is('two sent', byStatus.sent, 2);
  is('one interviewing', byStatus.interviewing, 1);
  is('one archived', byStatus.archived, 1);

  is('all four BR-4 statuses are present', a.by_status.length, 4);
  const order = a.by_status.map((s) => s.status).join(',');
  is('...in a stable order', order, 'draft,sent,interviewing,archived');

  truthy('by_type is reported', a.by_type.length > 0, JSON.stringify(a.by_type));
}

async function testAnalyticsIsolation(user, otherUser) {
  console.log('\n── SRS 5.3: analytics are per-user ──');

  const theirs = await api('GET', '/analytics', { token: otherUser.token });
  is("the other user's distribution is empty", theirs.data.score_distribution.total, 0);
  is("...their opportunities are empty", theirs.data.top_opportunities.items.length, 0);
  is("...their applications are zero", theirs.data.applications.total, 0);

  const mine = await api('GET', '/analytics', { token: user.token });
  truthy('...while the first user still has data', mine.data.score_distribution.total > 0);
}

async function testServiceDirectly(user) {
  console.log('\n── Service-level behaviour ──');

  const dist = await analyticsService.scoreDistribution(user.userId, -1);
  is('an unknown resume id gives an empty distribution, not an error', dist.total, 0);
  is('...with all five bands still present', dist.bands.length, 5);

  const apps = await analyticsService.applicationCounts(-1);
  is('an unknown user has zero applications', apps.total, 0);
  is('...with all four statuses present', apps.by_status.length, 4);

  is('the bands are the documented five', analyticsService.BANDS.length, 5);
  is('the statuses are BR-4s four', analyticsService.PROPOSAL_STATUSES.length, 4);
}

async function testUnavailableWording(user) {
  console.log('\n── SRS 4.16.2 exception flow: the exact wording ──');

  is(
    'the controller uses the SRS sentence verbatim',
    UNAVAILABLE,
    'System temporarily unavailable. Please try again later.'
  );

  // Force a failure and confirm the user sees that sentence, not a raw
  // PostgreSQL error.
  const realQuery = db.query;
  db.query = async () => { throw new Error('relation "job_matches" does not exist'); };
  let body = null;
  let status = null;
  try {
    const analyticsController = require('../controllers/analyticsController');
    const req = { user: { user_id: user.userId }, query: {} };
    const res = {
      status(code) { status = code; return this; },
      json(payload) { body = payload; return this; },
    };
    await analyticsController.overview(req, res, () => {});
  } finally {
    db.query = realQuery;
  }

  is('a database failure returns 503', status, 503);
  is('...with the SRS sentence', body?.message, UNAVAILABLE);
  truthy(
    '...and never leaks the SQL error',
    !/relation|does not exist/i.test(body?.message || ''),
    body?.message
  );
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
  console.log('  Module 10 — Notifications and Analytics');
  console.log('='.repeat(62));

  let serverUp = false;
  try {
    const res = await fetch(`http://localhost:${PORT}/api/health`);
    serverUp = res.ok;
  } catch { serverUp = false; }

  if (!serverUp) {
    console.log(`\n  The backend is not running on port ${PORT}. Start it with: npm run dev\n`);
    await db.pool.end().catch(() => {});
    process.exit(1);
  }

  const user = await makeUser('analytics');
  const otherUser = await makeUser('analytics_other');

  await testNotificationBasics(user);
  await testMarkRead(user);
  await testOwnership(user, otherUser);
  await testNotificationValidation(user);
  await testCreateRobustness(user);
  await testPagination(user);

  await testEmptyAnalytics(otherUser);
  await seedMatches(user);
  await testDistribution(user);
  await testTopOpportunities(user);
  await testSkillGaps(user);
  await testApplicationCounts(user);
  await testAnalyticsIsolation(user, otherUser);
  await testServiceDirectly(user);
  await testUnavailableWording(user);

  await cleanup();

  console.log('\n' + '='.repeat(62));
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('='.repeat(62) + '\n');

  await db.pool.end().catch(() => {});
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\n  Test run crashed:', err);
  await cleanup().catch(() => {});
  await db.pool.end().catch(() => {});
  process.exit(1);
});
