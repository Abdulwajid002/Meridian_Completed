require('dotenv').config();
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const resumeRoutes = require('./routes/resumeUploadRoutes');
const jobRoutes = require('./routes/jobRoutes');
const matchRoutes = require('./routes/matchRoutes');
const proposalRoutes = require('./routes/proposalRoutes');
const emailRoutes = require('./routes/emailRoutes');
const whatsappRoutes = require('./routes/whatsappRoutes');
const autoApplyRoutes = require('./routes/autoApplyRoutes');
const junniRoutes = require('./routes/junniRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const { errorHandler, notFound } = require('./middleware/errorMiddleware');
const { generalLimiter } = require('./middleware/rateLimitMiddleware');
const emailService = require('./services/emailService');
const db = require('./config/db');

const app = express();
const PORT = process.env.PORT || 5000;

// Fail fast on missing configuration rather than producing confusing runtime
// errors later. An unsigned JWT or a connectionless pool is not recoverable.
const REQUIRED_ENV = ['JWT_SECRET', 'DB_NAME', 'DB_USER'];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`\n  Missing required environment variables: ${missing.join(', ')}`);
  console.error('  Copy Backend/.env.example to Backend/.env and fill it in.\n');
  process.exit(1);
}

if (process.env.JWT_SECRET.length < 32) {
  console.warn(
    '\n  WARNING: JWT_SECRET is shorter than 32 characters. Generate a real one:\n' +
      '  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"\n'
  );
}

// ── Security headers ────────────────────────────────────────────────────
// Hand-rolled rather than pulling in helmet, so `npm install` needs nothing
// new. These are the headers that matter for a JSON API serving a separate SPA.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.removeHeader('X-Powered-By');
  next();
});

// ── CORS ────────────────────────────────────────────────────────────────
app.use(
  cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true,
  })
);

// ── Body parsers ────────────────────────────────────────────────────────
// Capped so an oversized JSON body cannot exhaust memory. Resume uploads go
// through multer, not through these, so 100kb is plenty.
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// ── General rate limit ──────────────────────────────────────────────────
app.use('/api', generalLimiter);

// ────────────────────────────────────────────────────────────────────────
// REMOVED: app.use('/uploads', express.static(...))
//
// That line served every uploaded resume over HTTP with no authentication.
// Filenames are predictable (resume_<userId>_<timestamp>_<originalName>), so
// anyone could enumerate and download other users' CVs. It violated:
//   SRS 5.3  — all routes except sign-up, login and the Gmail callback
//              shall require a valid JWT
//   SRS 5.3  — every database query shall be filtered by the user ID
//              from the JWT, so a user can never see another user's data
//   BR-1     — a user can access only their own resumes
//
// Resumes are now served by GET /api/resume/:id/download, which requires a
// valid JWT and verifies ownership before streaming the file.
// ────────────────────────────────────────────────────────────────────────

// ── Health check ────────────────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
  try {
    const dbTest = await db.query('SELECT NOW() as current_time');
    res.status(200).json({
      status: 'healthy',
      service: 'Meridian Backend API',
      database: 'connected',
      mail_transport: process.env.MAIL_TRANSPORT || 'console',
      timestamp: dbTest.rows[0].current_time,
    });
  } catch (error) {
    res.status(503).json({
      status: 'unhealthy',
      database: 'disconnected',
      error: error.message,
    });
  }
});

// ── Routes ──────────────────────────────────────────────────────────────
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/resume', resumeRoutes);
app.use('/api/jobs', jobRoutes);        // Module 4 — Job Discovery (REQ-5.x)
app.use('/api/matches', matchRoutes);  // Module 5 — Hybrid Matching (REQ-6.x)
app.use('/api/proposals', proposalRoutes); // Module 6 — Application Studio (REQ-7.x to REQ-9.x)
app.use('/api/emails', emailRoutes);       // Module 7 — Communication Hub (REQ-10.x, REQ-11.x)
app.use('/api/whatsapp', whatsappRoutes);  // Module 8 — WhatsApp job leads (REQ-12.x)
app.use('/api/auto-apply', autoApplyRoutes);     // Module 9 — Auto-Apply (REQ-13.x)
app.use('/api/junni', junniRoutes);              // Module 9 — Junni assistant (REQ-14.x)
app.use('/api/notifications', notificationRoutes); // Module 10 — Notifications (REQ-15.x)
app.use('/api/analytics', analyticsRoutes);      // Module 10 — Analytics (REQ-16.x)

// ── Error handling ──────────────────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

// ── Schema verification ─────────────────────────────────────────────────

const EXPECTED_TABLES = [
  'users', 'resumes', 'email_otps', 'jobs', 'job_matches',
  'proposals', 'gmail_tokens', 'emails', 'whatsapp_jobs', 'notifications',
];

// Columns added by a later migration than the one that created their table.
// These are exactly the ones a half-applied migration run leaves behind, so
// checking tables alone is not enough.
const EXPECTED_COLUMNS = [
  ['email_otps', 'attempts'],
  ['resumes', 'manual_skills'],
  ['job_matches', 'skill_overlap'],
  ['users', 'portfolio_url'],
  // Added by migration 011 for Module 6 (REQ-7.3 fallback evidence).
  ['proposals', 'model_used'],
  ['proposals', 'is_mock'],
  // Added by migrations 012 and 013 for Module 7.
  ['gmail_tokens', 'refresh_token_iv'],
  ['gmail_tokens', 'refresh_token_auth_tag'],
  ['emails', 'thread_id'],
  ['emails', 'message_id_header'],
  // Added by migration 014 for Module 8 (REQ-12.5 lead fields).
  ['whatsapp_jobs', 'contact_phone'],
  ['whatsapp_jobs', 'location'],
  ['whatsapp_jobs', 'skills'],
  ['whatsapp_jobs', 'job_id'],
];

/**
 * Verifies tables AND the columns the code writes to. Returns false, having
 * printed actionable instructions, if anything is missing.
 */
async function verifySchema() {
  let tables;
  try {
    const { rows } = await db.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [EXPECTED_TABLES]
    );
    tables = new Set(rows.map((r) => r.table_name));
  } catch (err) {
    console.error(`  Schema: could not be verified — ${err.message}`);
    return false;
  }

  const missingTables = EXPECTED_TABLES.filter((t) => !tables.has(t));
  const missingColumns = [];

  if (missingTables.length === 0) {
    const { rows } = await db.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'`
    );
    const have = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
    for (const [table, column] of EXPECTED_COLUMNS) {
      if (!have.has(`${table}.${column}`)) missingColumns.push(`${table}.${column}`);
    }
  }

  if (missingTables.length === 0 && missingColumns.length === 0) {
    console.log('  Schema: all 10 tables present, required columns present');
    return true;
  }

  console.error('\n' + '='.repeat(55));
  console.error('  REFUSING TO START — the database schema is incomplete.');
  console.error('='.repeat(55));
  console.error(`  Connected to database : ${process.env.DB_NAME}`);
  console.error(`  Host and port         : ${process.env.DB_HOST}:${process.env.DB_PORT || 5432}`);

  if (missingTables.length > 0) {
    console.error(`\n  Missing tables  (${missingTables.length}/10): ${missingTables.join(', ')}`);
  }
  if (missingColumns.length > 0) {
    console.error(`\n  Missing columns: ${missingColumns.join(', ')}`);
    console.error('  A column missing while its table exists means a migration');
    console.error('  run was aborted part-way through.');
  }

  console.error('\n  To fix, from the Backend folder:\n');
  console.error('    node scripts/migrate.js\n');
  console.error('  If that reports everything as already applied, you are connected');
  console.error('  to a DIFFERENT database than the one you migrated. Run:\n');
  console.error('    node scripts/doctor.js\n');
  console.error('  which prints the database it actually reached, lists every other');
  console.error('  database on the server, and names exactly what is missing.');
  console.error('='.repeat(55) + '\n');

  return false;
}

// ── Startup ─────────────────────────────────────────────────────────────
async function start() {
  console.log('\n' + '='.repeat(55));
  console.log('  Meridian Backend');
  console.log('='.repeat(55));

  // Confirm the database is actually reachable before announcing readiness.
  try {
    await db.query('SELECT 1');
    console.log(`  Database: connected to ${process.env.DB_NAME}`);
  } catch (err) {
    console.error(`  Database: CONNECTION FAILED — ${err.message}`);
    console.error('  Check DB_* values in Backend/.env, and that PostgreSQL is running.');
  }

  // ────────────────────────────────────────────────────────────────────
  // Refuse to start on an incomplete schema.
  //
  // This used to be a warning, and the server started anyway — so a
  // half-migrated database looked fine at boot and then failed on the first
  // insert with something like:
  //   column "attempts" of relation "email_otps" does not exist
  // which gives no hint that the real problem is an unapplied migration, or
  // that DB_NAME points at a database you never migrated.
  //
  // Set SKIP_SCHEMA_CHECK=true to override, but the honest fix is to run the
  // migrations.
  // ────────────────────────────────────────────────────────────────────
  if (process.env.SKIP_SCHEMA_CHECK !== 'true') {
    const schemaOk = await verifySchema();
    if (!schemaOk) {
      await db.pool.end().catch(() => {});
      process.exit(1);
    }
  }

  // Report mail configuration at boot instead of at first registration.
  await emailService.verifyTransport();

  app.listen(PORT, () => {
    console.log(`  Listening on http://localhost:${PORT}`);
    console.log(`  Health check  http://localhost:${PORT}/api/health`);
    console.log(`  NODE_ENV      ${process.env.NODE_ENV || '(unset — treated as production)'}`);
    console.log('='.repeat(55) + '\n');
  });
}

start();

// A rejected promise that nobody caught would otherwise terminate the process
// silently on newer Node versions.
process.on('unhandledRejection', (reason) => {
  console.error('  Unhandled promise rejection:', reason);
});

module.exports = app;
