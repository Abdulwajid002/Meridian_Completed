/**
 * SMTP diagnostic.
 *
 *   node scripts/test_smtp.js
 *
 * Prints the real SMTP conversation and the actual error code. The application
 * error handler flattens mail failures into a generic 500, which is why the
 * original "SMTP not working" problem was so hard to pin down — the cause never
 * reached the terminal.
 *
 * Read the error code against this table:
 *
 *   EAUTH / 535-5.7.8     Credentials rejected. The App Password is revoked,
 *                         or the domain is not hosted on this SMTP server.
 *                         Institutional Google Workspace accounts usually have
 *                         App Passwords disabled by the admin — you cannot fix
 *                         that yourself. Use a transactional provider.
 *
 *   ECONNREFUSED          Port blocked. Campus or ISP firewall. Try port 587
 *   ETIMEDOUT             instead of 465, or test on mobile data.
 *
 *   ESOCKET               TLS problem, usually a filtering proxy intercepting
 *   self-signed cert      the connection. Test off the campus network.
 *
 *   VERIFY OK, no email   Authentication works, delivery does not. Check spam,
 *                         then check whether the sending domain is allowed to
 *                         relay through this server.
 */

require('dotenv').config();
const nodemailer = require('nodemailer');

const HOST = process.env.SMTP_HOST;
const PORT = Number(process.env.SMTP_PORT || 587);
const USER = process.env.SMTP_USER;
const PASS = process.env.SMTP_PASS;
const TO = process.argv[2] || USER || process.env.MAIL_FROM_ADDRESS;

function header() {
  console.log('\n' + '='.repeat(62));
  console.log('  Meridian SMTP diagnostic');
  console.log('='.repeat(62));
  console.log(`  Node version     : ${process.version}`);

  const major = Number(process.version.slice(1).split('.')[0]);
  if (major < 20) {
    console.log('  >> WARNING: nodemailer@10 requires Node 20 or newer.');
    console.log('     On this version the backend will not start at all.');
  }

  console.log(`  MAIL_TRANSPORT   : ${process.env.MAIL_TRANSPORT || '(unset, defaults to console)'}`);
  console.log(`  SMTP_HOST        : ${HOST || '(not set)'}`);
  console.log(`  SMTP_PORT        : ${PORT}  (secure=${PORT === 465})`);
  console.log(`  SMTP_USER        : ${USER || '(not set)'}`);
  console.log(`  SMTP_PASS        : ${PASS ? `set, ${PASS.length} chars` : '(not set)'}`);
  console.log(`  Sending test to  : ${TO || '(nothing — pass an address as an argument)'}`);
  console.log('='.repeat(62) + '\n');
}

async function run() {
  header();

  if (!HOST) {
    console.error('SMTP_HOST is not set in Backend/.env — nothing to test.\n');
    console.error('Pick a provider and fill in the SMTP_* variables:');
    console.error('  Brevo     smtp-relay.brevo.com      port 587');
    console.error('  Resend    smtp.resend.com           port 587');
    console.error('  Mailtrap  sandbox.smtp.mailtrap.io  port 2525');
    console.error('  Gmail     smtp.gmail.com            port 465  (needs 2FA + App Password)\n');
    process.exit(1);
  }

  if (!TO) {
    console.error('No recipient. Run: node scripts/test_smtp.js you@example.com\n');
    process.exit(1);
  }

  const transporter = nodemailer.createTransport({
    host: HOST,
    port: PORT,
    secure: PORT === 465,
    auth: USER || PASS ? { user: USER, pass: PASS } : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    logger: true, // print the full SMTP conversation
    debug: true,
  });

  try {
    console.log('--- STEP 1: verify() — connect, STARTTLS, authenticate ---\n');
    await transporter.verify();
    console.log('\n>> VERIFY OK: the server accepted these credentials.\n');
  } catch (err) {
    console.error('\n>> VERIFY FAILED');
    console.error(`   code         : ${err.code || 'n/a'}`);
    console.error(`   responseCode : ${err.responseCode || 'n/a'}`);
    console.error(`   command      : ${err.command || 'n/a'}`);
    console.error(`   response     : ${err.response || err.message}`);
    console.error('\n   Match the code against the table at the top of this file.\n');
    process.exit(1);
  }

  try {
    console.log('--- STEP 2: sendMail() — actual delivery ---\n');
    const info = await transporter.sendMail({
      from: `"${process.env.MAIL_FROM_NAME || 'Meridian'}" <${
        process.env.MAIL_FROM_ADDRESS || USER
      }>`,
      to: TO,
      subject: 'Meridian SMTP test',
      text: 'If you can read this, SMTP works. Set MAIL_TRANSPORT=smtp in Backend/.env.',
    });

    console.log('\n>> SENT');
    console.log(`   messageId : ${info.messageId}`);
    console.log(`   accepted  : ${JSON.stringify(info.accepted)}`);
    console.log(`   rejected  : ${JSON.stringify(info.rejected)}`);
    console.log(`   response  : ${info.response}`);
    console.log(`\n   Now check the inbox for ${TO}, including the spam folder.`);
    console.log('   If it arrived, set MAIL_TRANSPORT=smtp in Backend/.env.\n');
    process.exit(0);
  } catch (err) {
    console.error('\n>> SEND FAILED (auth worked, delivery did not)');
    console.error(`   code         : ${err.code || 'n/a'}`);
    console.error(`   responseCode : ${err.responseCode || 'n/a'}`);
    console.error(`   response     : ${err.response || err.message}`);
    console.error('\n   Authentication succeeded, so this is a delivery or relay');
    console.error('   restriction: the sending address may not be allowed to relay\n');
    process.exit(1);
  }
}

run();
