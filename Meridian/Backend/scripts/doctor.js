/**
 * Meridian setup doctor.
 *
 *   node scripts/doctor.js
 *
 * Answers the question "why is my database wrong?" definitively. It reports
 * exactly which server, database, user and schema it connected to, then
 * checks every table and every column the application code requires, and
 * prints the command to fix whatever is missing.
 *
 * Written after "column attempts of relation email_otps does not exist"
 * persisted even with correct migration files, because nothing in the project
 * could tell you WHICH database was actually being used. A connection string
 * spread across five environment variables is easy to get subtly wrong — a
 * second Postgres instance on another port, a different DB_NAME than the one
 * you migrated, a stale .env in the wrong folder.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../config/db');

// Every table and the columns the code actually reads or writes. If a column
// is listed here and missing from the database, some query will fail at
// runtime — which is exactly the class of bug this script exists to catch.
const REQUIRED = {
  users: ['user_id', 'full_name', 'email', 'password_hash', 'role', 'phone',
          'linkedin_url', 'github_url', 'portfolio_url', 'location', 'created_at'],
  resumes: ['resume_id', 'user_id', 'file_path', 'original_name', 'raw_text',
            'extracted_skills', 'manual_skills', 'status', 'is_active', 'uploaded_at'],
  email_otps: ['otp_id', 'email', 'otp_code', 'purpose', 'temp_payload',
               'attempts', 'expires_at', 'created_at'],
  jobs: ['job_id', 'title', 'company', 'location', 'description', 'job_url',
         'source', 'employment_type', 'salary', 'is_remote', 'posted_at', 'fetched_at'],
  job_matches: ['match_id', 'user_id', 'resume_id', 'job_id', 'match_score',
                'skill_overlap', 'tfidf_score', 'matched_skills', 'missing_skills', 'matched_at'],
  proposals: ['proposal_id', 'user_id', 'job_id', 'proposal_type', 'proposal_text',
              'status', 'created_at', 'updated_at'],
  gmail_tokens: ['user_id', 'access_token_enc', 'refresh_token_enc', 'token_iv',
                 'token_auth_tag', 'scope', 'token_expiry', 'connected_at', 'updated_at'],
  emails: ['email_id', 'user_id', 'gmail_message_id', 'direction', 'sender',
           'recipient', 'subject', 'body', 'snippet', 'category', 'company_name',
           'summary', 'message_date', 'synced_at'],
  whatsapp_jobs: ['id', 'source_channel', 'source_channel_name', 'message_hash',
                  'raw_text', 'title', 'company', 'contact_email', 'budget',
                  'is_extracted', 'received_at', 'created_at'],
  notifications: ['notification_id', 'user_id', 'type', 'title', 'message',
                  'link', 'is_read', 'created_at'],
};

const REQUIRED_INDEXES = [
  ['idx_resumes_one_active', 'one active resume per user (SRS 6.1)'],
  ['idx_jobs_url', 'job de-duplication by URL (REQ-5.2)'],
  ['idx_job_matches_unique', 'unique match per user+resume+job (REQ-6.6)'],
  ['idx_email_otps_lookup', 'fast OTP lookup'],
];

let problems = [];

function line(char = '─', n = 64) {
  return char.repeat(n);
}

function section(title) {
  console.log(`\n${title}\n${line()}`);
}

async function reportConnection() {
  section('1. Connection — is this the database you think it is?');

  console.log(`  .env read from : ${path.join(__dirname, '..', '.env')}`);
  if (!fs.existsSync(path.join(__dirname, '..', '.env'))) {
    console.log('  >> Backend/.env DOES NOT EXIST. Copy .env.example to .env.');
    problems.push('Backend/.env is missing');
  }

  console.log(`  DB_HOST        : ${process.env.DB_HOST || '(unset)'}`);
  console.log(`  DB_PORT        : ${process.env.DB_PORT || '(unset, defaults to 5432)'}`);
  console.log(`  DB_USER        : ${process.env.DB_USER || '(unset)'}`);
  console.log(`  DB_NAME        : ${process.env.DB_NAME || '(unset)'}`);

  try {
    const { rows } = await db.query(
      `SELECT current_database() AS db, current_user AS usr,
              current_schema() AS schema, inet_server_port() AS port,
              version() AS version`
    );
    const r = rows[0];
    console.log('');
    console.log(`  >> ACTUALLY CONNECTED TO:`);
    console.log(`     database : ${r.db}`);
    console.log(`     user     : ${r.usr}`);
    console.log(`     schema   : ${r.schema}`);
    console.log(`     port     : ${r.port}`);
    console.log(`     server   : ${String(r.version).split(',')[0]}`);

    if (r.schema !== 'public') {
      console.log(`  >> WARNING: default schema is "${r.schema}", not "public".`);
      console.log('     Migrations create tables in public. Check your search_path.');
      problems.push(`default schema is ${r.schema}, not public`);
    }
    return true;
  } catch (err) {
    console.log('');
    console.log(`  >> CANNOT CONNECT: ${err.message}`);
    console.log('     Check that PostgreSQL is running and the DB_* values above are right.');
    problems.push(`cannot connect: ${err.message}`);
    return false;
  }
}

async function reportOtherDatabases() {
  section('2. Other databases on this server — did you migrate the wrong one?');

  try {
    const { rows } = await db.query(
      `SELECT datname FROM pg_database
        WHERE datistemplate = false AND datname <> 'postgres'
        ORDER BY datname`
    );
    const current = (await db.query('SELECT current_database() AS db')).rows[0].db;

    for (const r of rows) {
      console.log(`  ${r.datname === current ? '->' : '  '} ${r.datname}${r.datname === current ? '   (connected)' : ''}`);
    }

    if (rows.length > 1) {
      console.log('');
      console.log('  More than one database exists. If you ran the migration against a');
      console.log('  different one, this is your problem — DB_NAME in Backend/.env must');
      console.log('  name the database you migrated.');
    }
  } catch (err) {
    console.log(`  Could not list databases: ${err.message}`);
  }
}

async function reportMigrations() {
  section('3. Migration ledger');

  try {
    const { rows } = await db.query(
      'SELECT filename, applied_at FROM schema_migrations ORDER BY filename'
    );

    if (rows.length === 0) {
      console.log('  schema_migrations is EMPTY — no migration has ever run here.');
      problems.push('no migrations applied');
    } else {
      for (const r of rows) {
        console.log(`  applied  ${r.filename}  (${new Date(r.applied_at).toLocaleString()})`);
      }
    }

    const dir = path.join(__dirname, '..', 'migrations');
    const onDisk = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
      : [];
    const applied = new Set(rows.map((r) => r.filename));
    const pending = onDisk.filter((f) => !applied.has(f));

    if (pending.length > 0) {
      console.log('');
      for (const f of pending) console.log(`  PENDING  ${f}`);
      problems.push(`${pending.length} migration(s) never applied`);
    }
  } catch (err) {
    if (err.code === '42P01') {
      console.log('  The schema_migrations table does not exist.');
      console.log('  No migration has ever run against THIS database.');
      problems.push('schema_migrations table missing — migrations never run here');
    } else {
      console.log(`  Could not read the ledger: ${err.message}`);
    }
  }
}

async function reportSchema() {
  section('4. Tables and columns the code requires');

  const { rows } = await db.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'`
  );

  const actual = new Map();
  for (const r of rows) {
    if (!actual.has(r.table_name)) actual.set(r.table_name, new Set());
    actual.get(r.table_name).add(r.column_name);
  }

  for (const [table, columns] of Object.entries(REQUIRED)) {
    if (!actual.has(table)) {
      console.log(`  MISSING TABLE   ${table}`);
      problems.push(`table ${table} is missing`);
      continue;
    }

    const have = actual.get(table);
    const missing = columns.filter((c) => !have.has(c));

    if (missing.length === 0) {
      console.log(`  ok              ${table}  (${columns.length} columns)`);
    } else {
      console.log(`  MISSING COLUMNS ${table}: ${missing.join(', ')}`);
      problems.push(`${table} is missing: ${missing.join(', ')}`);
    }
  }
}

async function reportIndexes() {
  section('5. Constraints that enforce the SRS rules');

  const { rows } = await db.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
  );
  const have = new Set(rows.map((r) => r.indexname));

  for (const [name, why] of REQUIRED_INDEXES) {
    if (have.has(name)) {
      console.log(`  ok        ${name}  — ${why}`);
    } else {
      console.log(`  MISSING   ${name}  — ${why}`);
      problems.push(`index ${name} is missing`);
    }
  }
}

async function reportDataHealth() {
  section('6. Data that could block a migration');

  try {
    const dup = await db.query(
      `SELECT user_id, COUNT(*)::int AS n FROM resumes
        WHERE is_active = TRUE GROUP BY user_id HAVING COUNT(*) > 1`
    );
    if (dup.rows.length === 0) {
      console.log('  ok   no user has more than one active resume');
    } else {
      for (const r of dup.rows) {
        console.log(`  >>   user ${r.user_id} has ${r.n} active resumes`);
      }
      console.log('       Re-running 002_resumes.sql will deactivate all but the newest.');
    }
  } catch {
    console.log('  --   resumes table not present yet');
  }

  try {
    const bad = await db.query(
      `SELECT DISTINCT status FROM resumes
        WHERE status NOT IN ('pending','processed','failed')`
    );
    if (bad.rows.length === 0) {
      console.log('  ok   all resume status values are valid');
    } else {
      console.log(`  >>   unexpected resume status value(s): ${bad.rows.map((r) => r.status).join(', ')}`);
      console.log('       The CHECK constraint is skipped while these exist. Fix them, then re-run the migration.');
    }
  } catch {
    /* table absent */
  }

  try {
    const bad = await db.query(
      `SELECT DISTINCT purpose FROM email_otps
        WHERE purpose NOT IN ('SIGNUP','FORGOT_PASSWORD')`
    );
    if (bad.rows.length === 0) {
      console.log('  ok   all OTP purpose values are valid');
    } else {
      console.log(`  >>   unexpected OTP purpose value(s): ${bad.rows.map((r) => r.purpose).join(', ')}`);
      console.log('       Re-running 003_email_otps.sql will clean these.');
    }
  } catch {
    console.log('  --   email_otps table not present yet');
  }
}

function reportEnv() {
  section('7. Other environment settings');

  const major = Number(process.version.slice(1).split('.')[0]);
  console.log(`  Node            : ${process.version}${major < 20 ? '   >> TOO OLD — nodemailer@10 needs Node 20+' : ''}`);
  if (major < 20) problems.push(`Node ${process.version} is too old; nodemailer@10 requires Node 20+`);

  console.log(`  NODE_ENV        : ${process.env.NODE_ENV || '(unset — treated as production)'}`);
  console.log(`  MAIL_TRANSPORT  : ${process.env.MAIL_TRANSPORT || '(unset, defaults to console)'}`);

  if ((process.env.MAIL_TRANSPORT || '').toLowerCase() === 'smtp' && !process.env.SMTP_HOST) {
    console.log('  >> MAIL_TRANSPORT=smtp but SMTP_HOST is empty.');
    problems.push('MAIL_TRANSPORT=smtp with no SMTP_HOST');
  }

  for (const key of ['JWT_SECRET', 'INTERNAL_API_KEY']) {
    const val = process.env[key];
    if (!val) {
      console.log(`  ${key.padEnd(16)}: NOT SET`);
      problems.push(`${key} is not set`);
    } else if (val.length < 32) {
      console.log(`  ${key.padEnd(16)}: set but only ${val.length} chars — generate a longer one`);
    } else {
      console.log(`  ${key.padEnd(16)}: set (${val.length} chars)`);
    }
  }
}

async function run() {
  console.log(`\n${line('=')}`);
  console.log('  Meridian setup doctor');
  console.log(line('='));

  const connected = await reportConnection();

  if (connected) {
    await reportOtherDatabases();
    await reportMigrations();
    await reportSchema();
    await reportIndexes();
    await reportDataHealth();
  }

  reportEnv();

  console.log(`\n${line('=')}`);
  if (problems.length === 0) {
    console.log('  Everything checks out. Start the services and run:');
    console.log('    node scripts/test_otp_flows.js');
  } else {
    console.log(`  ${problems.length} problem(s) found:\n`);
    problems.forEach((p, i) => console.log(`   ${i + 1}. ${p}`));
    console.log('\n  Most of these are fixed by running the migrations against THIS');
    console.log('  database — check the database name in section 1 is the one you');
    console.log('  expect, then:\n');
    console.log('    node scripts/migrate.js\n');
  }
  console.log(line('=') + '\n');

  await db.pool.end();
  process.exit(problems.length === 0 ? 0 : 1);
}

run().catch(async (err) => {
  console.error(`\nDoctor failed unexpectedly: ${err.message}\n`);
  await db.pool.end().catch(() => {});
  process.exit(1);
});
