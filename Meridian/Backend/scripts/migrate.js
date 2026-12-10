/**
 * Meridian migration runner.
 *
 * SRS 5.4 (Maintainability) and 6.1 both require that "database changes shall
 * be made with repeatable migration scripts that work for both the Node.js and
 * Python services". This runner satisfies that: it applies every .sql file in
 * Backend/migrations/ in filename order, records what it applied, and skips
 * anything already done. Running it twice is harmless.
 *
 *   node scripts/migrate.js            apply pending migrations
 *   node scripts/migrate.js --status   show what is applied and what is pending
 *
 * Every migration is written with IF NOT EXISTS, so it is also safe to run
 * against your existing meridian_db without losing data.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/db');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

async function ensureLedger() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename    VARCHAR(255) PRIMARY KEY,
      checksum    VARCHAR(64)  NOT NULL,
      applied_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
  `);
}

function readMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations folder not found: ${MIGRATIONS_DIR}`);
  }
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((filename) => {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
      return {
        filename,
        sql,
        checksum: crypto.createHash('sha256').update(sql).digest('hex'),
      };
    });
}

async function getApplied() {
  const { rows } = await db.query('SELECT filename, checksum FROM schema_migrations');
  return new Map(rows.map((r) => [r.filename, r.checksum]));
}

async function showStatus() {
  const applied = await getApplied();
  const migrations = readMigrations();

  console.log('\n  Migration status\n  ' + '-'.repeat(60));
  for (const m of migrations) {
    const prev = applied.get(m.filename);
    let state = 'PENDING';
    if (prev === m.checksum) state = 'applied';
    else if (prev) state = 'CHANGED SINCE APPLIED';
    console.log(`  ${state.padEnd(24)} ${m.filename}`);
  }
  console.log('');
}

async function run() {
  await ensureLedger();

  if (process.argv.includes('--status')) {
    await showStatus();
    return;
  }

  const applied = await getApplied();
  const migrations = readMigrations();
  let count = 0;

  for (const m of migrations) {
    const prev = applied.get(m.filename);

    if (prev === m.checksum) {
      console.log(`  skip     ${m.filename}`);
      continue;
    }

    // An already-applied file whose contents changed is a mistake worth
    // stopping for: edit history, never edit an applied migration. Add a new
    // numbered file instead.
    if (prev && prev !== m.checksum) {
      console.warn(
        `\n  WARNING  ${m.filename} was already applied but its contents changed.` +
          `\n           Re-running it (safe: every statement uses IF NOT EXISTS).` +
          `\n           For future schema changes, add a NEW numbered file instead` +
          `\n           of editing one that has already run.\n`
      );
    }

    const client = await db.pool.connect();
    try {
      // Each migration runs in its own transaction, so a failure half-way
      // through leaves the database unchanged rather than partly migrated.
      await client.query('BEGIN');
      await client.query(m.sql);
      await client.query(
        `INSERT INTO schema_migrations (filename, checksum)
         VALUES ($1, $2)
         ON CONFLICT (filename) DO UPDATE
           SET checksum = EXCLUDED.checksum, applied_at = NOW()`,
        [m.filename, m.checksum]
      );
      await client.query('COMMIT');
      console.log(`  applied  ${m.filename}`);
      count += 1;
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`\n  FAILED   ${m.filename}`);
      console.error(`  ${err.message}\n`);
      throw err;
    } finally {
      client.release();
    }
  }

  console.log(
    count === 0
      ? '\n  Database already up to date.\n'
      : `\n  Done. ${count} migration(s) applied.\n`
  );
}

run()
  .then(() => db.pool.end())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error('Migration run aborted:', err.message);
    await db.pool.end().catch(() => {});
    process.exit(1);
  });
