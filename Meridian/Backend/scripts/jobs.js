/**
 * Job source diagnostic and cleanup.
 *
 *   node scripts/jobs.js                 show what mode is active and what is stored
 *   node scripts/jobs.js --probe         make ONE real RapidAPI call and report it
 *   node scripts/jobs.js --clear-samples delete the built-in sample jobs
 *   node scripts/jobs.js --clear-all     delete EVERY stored job
 *
 * Written because "the same jobs keep appearing" has one of four causes and
 * the UI cannot tell them apart:
 *
 *   1. Sample jobs are still sitting in the database. The jobs table is a
 *      STORE, not a live feed — switching to live mode does not remove what
 *      was already saved.
 *   2. JSEARCH_MODE is still mock.
 *   3. RAPIDAPI_KEY is missing, so mode `auto` silently serves fixtures.
 *   4. The backend was not restarted after editing .env — dotenv reads the
 *      file once, at startup.
 *
 * This prints which one it is.
 */

require('dotenv').config();
const db = require('../config/db');

const MODE = (process.env.JSEARCH_MODE || 'auto').toLowerCase();
const KEY = process.env.RAPIDAPI_KEY || '';

function line(c = '─', n = 62) { return c.repeat(n); }

async function status() {
  console.log(`\n${line('=')}`);
  console.log('  Meridian — job source status');
  console.log(line('='));

  // ── Configuration ────────────────────────────────────────────────
  console.log('\n1. Configuration (as this process reads it)\n' + line());
  console.log(`  JSEARCH_MODE   : ${process.env.JSEARCH_MODE || '(unset, defaults to auto)'}`);
  console.log(`  RAPIDAPI_KEY   : ${KEY ? `set, ${KEY.length} chars` : 'NOT SET'}`);
  console.log(`  RAPIDAPI_HOST  : ${process.env.RAPIDAPI_HOST || 'jsearch.p.rapidapi.com'}`);
  console.log(`  RAPIDAPI_PATH  : ${process.env.RAPIDAPI_SEARCH_PATH || '/search'}`);
  console.log(`  DB_NAME        : ${process.env.DB_NAME}`);

  const servingMock = MODE === 'mock' || (MODE === 'auto' && !KEY);

  console.log('');
  if (servingMock) {
    console.log('  >> NEW SYNCS WILL SERVE SAMPLE JOBS, not real listings.');
    if (MODE === 'mock') {
      console.log('     Reason: JSEARCH_MODE=mock.');
      console.log('     To go live: set JSEARCH_MODE=live and RAPIDAPI_KEY in Backend/.env.');
    } else {
      console.log('     Reason: JSEARCH_MODE=auto and RAPIDAPI_KEY is empty.');
      console.log('     To go live: set RAPIDAPI_KEY in Backend/.env.');
    }
  } else {
    console.log('  >> New syncs will call RapidAPI JSearch for real listings.');
  }

  // ── What is stored ───────────────────────────────────────────────
  console.log('\n2. What is already in the database\n' + line());

  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT source, COUNT(*)::int AS n,
              MIN(job_url) AS sample_url,
              MAX(fetched_at) AS newest
         FROM jobs GROUP BY source ORDER BY source`
    ));
  } catch (err) {
    console.log(`  Could not read the jobs table: ${err.message}`);
    console.log('  Run: npm run migrate');
    return { servingMock, sampleCount: 0 };
  }

  if (rows.length === 0) {
    console.log('  The jobs table is EMPTY. Press "Fetch jobs" in the app.');
    return { servingMock, sampleCount: 0 };
  }

  let sampleCount = 0;
  for (const r of rows) {
    const label = r.source === 'sample' ? 'SAMPLE (built-in test data)' : r.source;
    console.log(`  ${String(r.n).padStart(4)}  ${label}`);
    console.log(`        e.g. ${r.sample_url}`);
    console.log(`        newest fetched: ${new Date(r.newest).toLocaleString()}`);
    if (r.source === 'sample') sampleCount = r.n;
  }

  // ── The actual diagnosis ─────────────────────────────────────────
  console.log('\n3. Why you are seeing what you are seeing\n' + line());

  if (sampleCount > 0 && !servingMock) {
    console.log(`  You are in LIVE mode, but ${sampleCount} SAMPLE job(s) are still stored.`);
    console.log('  The Jobs page reads from the database, so those keep appearing');
    console.log('  alongside any real ones. Remove them:\n');
    console.log('      node scripts/jobs.js --clear-samples\n');
    console.log('  Then press "Fetch jobs" again.');
  } else if (sampleCount > 0 && servingMock) {
    console.log(`  Every stored job is a SAMPLE, and new syncs will serve samples too.`);
    console.log('  That is why the same jobs keep coming back. To get real listings:\n');
    console.log('    1. Get a key at rapidapi.com -> search "JSearch" -> Subscribe (free)');
    console.log('    2. In Backend/.env:   JSEARCH_MODE=live');
    console.log('                          RAPIDAPI_KEY=your_key_here');
    console.log('    3. RESTART the backend  (Ctrl+C, then npm run dev)');
    console.log('    4. node scripts/jobs.js --clear-samples');
    console.log('    5. Press "Fetch jobs" in the app\n');
    console.log('  Step 3 is the one people miss: .env is read once, at startup.');
  } else if (sampleCount === 0 && !servingMock) {
    console.log('  Live mode, no sample jobs stored. Everything you see is real.');
  } else {
    console.log('  Mock mode is on but nothing is stored yet. Press "Fetch jobs".');
  }

  console.log('');
  return { servingMock, sampleCount };
}

async function clearSamples() {
  // Matches on URL as well as source.
  //
  // Fixtures synced before the source='sample' fix were stored with
  // source='jsearch', exactly like live results, so deleting by source alone
  // would leave them behind. Every fixture's apply link is on example.com —
  // IANA's reserved documentation domain, which no real employer can use —
  // so that pattern catches the legacy rows safely.
  const { rows } = await db.query(
    `DELETE FROM jobs
      WHERE source = 'sample'
         OR job_url LIKE 'https://example.com/%'
         OR job_url LIKE 'http://example.com/%'
      RETURNING job_id`
  );
  console.log(`\n  Deleted ${rows.length} sample job(s).`);
  console.log('  Their match scores went too (ON DELETE CASCADE), which is correct —');
  console.log('  a score against a fake job is not worth keeping.\n');
  console.log('  Now press "Fetch jobs" in the app.\n');
}

async function clearAll() {
  const { rows } = await db.query('DELETE FROM jobs RETURNING job_id');
  console.log(`\n  Deleted ALL ${rows.length} job(s) and their match scores.\n`);
}

/**
 * One real request to RapidAPI, reported raw.
 *
 * The backend can only tell you the status code it received. This shows the
 * exact URL that was called and the body that came back, which is what
 * actually distinguishes a wrong host from a lapsed subscription from a
 * mistyped key — all of which surface in the app as a bare HTTP number.
 *
 * Costs one request from the monthly quota. Nothing is written to the database.
 */
async function probe() {
  const axios = require('axios');

  const host = process.env.RAPIDAPI_HOST || 'jsearch.p.rapidapi.com';
  const path = process.env.RAPIDAPI_SEARCH_PATH || '/search';
  const url = `https://${host}${path}`;

  console.log(`\n${line('=')}`);
  console.log('  RapidAPI live probe — one request, nothing saved');
  console.log(line('='));

  if (!KEY) {
    console.log('\n  RAPIDAPI_KEY is not set in Backend/.env. Nothing to probe.');
    console.log('  Set it, or use JSEARCH_MODE=mock to work with sample jobs.\n');
    return;
  }

  console.log(`\n  URL : ${url}`);
  console.log(`  Key : set, ${KEY.length} chars, ending ...${KEY.slice(-4)}`);
  console.log('  Query: "javascript developer", page 1\n');

  let res;
  try {
    res = await axios.get(url, {
      params: { query: 'javascript developer', page: '1', num_pages: '1' },
      headers: { 'X-RapidAPI-Key': KEY, 'X-RapidAPI-Host': host },
      timeout: 25000,
      // Accept every status: a 404 or 403 IS the result we want to report,
      // not an exception to swallow.
      validateStatus: () => true,
    });
  } catch (err) {
    if (err.response) {
      res = err.response;
    } else {
      console.log(`  Could not reach RapidAPI at all: ${err.code || err.message}`);
      console.log('  That is a network or DNS problem, not a key or subscription problem.\n');
      return;
    }
  }

  console.log(`  HTTP ${res.status}\n`);

  const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2);
  console.log('  Response body (first 600 characters):');
  console.log('  ' + body.slice(0, 600).replace(/\n/g, '\n  '));
  console.log('');

  const verdicts = {
    200: 'Working. If the app still serves samples, the cause is JSEARCH_MODE or stale rows — see `node scripts/jobs.js`.',
    401: 'The key is wrong or revoked. Copy it again from rapidapi.com -> your apps -> Security.',
    403: 'The key is valid but not authorised for JSearch. Subscribe to JSearch (the free Basic plan is enough).',
    404: 'The host or path does not resolve to an API this key can reach. Check RAPIDAPI_HOST is '
      + "'jsearch.p.rapidapi.com' and RAPIDAPI_SEARCH_PATH is '/search'. If both are right, the "
      + 'JSearch subscription has lapsed or was cancelled — re-subscribe on rapidapi.com.',
    429: 'Monthly quota reached. Wait for the reset, upgrade the plan, or use JSEARCH_MODE=mock.',
  };

  console.log('  Verdict:');
  console.log(`  ${verdicts[res.status] || `Unexpected status ${res.status}. The body above is the best clue.`}\n`);
}

async function run() {
  const arg = process.argv[2];

  try {
    if (arg === '--probe') {
      await probe();
    } else if (arg === '--clear-samples') {
      await clearSamples();
    } else if (arg === '--clear-all') {
      await clearAll();
    } else {
      await status();
    }
  } catch (err) {
    console.error(`\n  Failed: ${err.message}\n`);
    await db.pool.end().catch(() => {});
    process.exit(1);
  }

  await db.pool.end();
  process.exit(0);
}

run();
