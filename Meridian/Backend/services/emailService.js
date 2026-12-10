const nodemailer = require('nodemailer');

/**
 * Email delivery for OTP verification.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. No more `service: 'gmail'`. That shorthand forces smtp.gmail.com:465 and
 *    silently ignores any host/port you set alongside it. The original code
 *    pointed it at an institutional @szabist.pk address, which fails with
 *    535-5.7.8 if the domain is not hosted on Google, and also fails if it is
 *    on Google Workspace but the campus admin has disabled App Passwords —
 *    which is the usual default. A generic SMTP transport works with any
 *    provider and is configured entirely through environment variables.
 *
 * 2. MAIL_TRANSPORT=console prints the OTP to the terminal instead of sending
 *    it. Development needs no mail server, and a dead network on viva day
 *    cannot break the signup demo.
 *
 * 3. verifyTransport() is called at startup, so a broken configuration is
 *    reported when the server boots rather than when a student tries to
 *    register.
 *
 * 4. Errors are wrapped with a statusCode and a human-readable reason, so the
 *    real SMTP failure reaches the logs instead of being flattened into a
 *    generic 500 by errorMiddleware.
 */

const MODE = (process.env.MAIL_TRANSPORT || 'console').toLowerCase();

const FROM_NAME = process.env.MAIL_FROM_NAME || 'Meridian Assistant';
const FROM_ADDRESS =
  process.env.MAIL_FROM_ADDRESS || process.env.SMTP_USER || 'no-reply@meridian.app';

let transporter = null;

function buildTransport() {
  if (MODE !== 'smtp') return null;

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);

  if (!host) {
    throw new Error(
      'MAIL_TRANSPORT=smtp but SMTP_HOST is not set. ' +
        'Set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS in Backend/.env, ' +
        'or set MAIL_TRANSPORT=console for development.'
    );
  }

  return nodemailer.createTransport({
    host,
    port,
    // Implicit TLS on 465, STARTTLS on everything else. Set explicitly so the
    // behaviour is visible rather than inferred from a service name.
    secure: port === 465,
    auth:
      process.env.SMTP_USER || process.env.SMTP_PASS
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
}

function getTransport() {
  if (MODE !== 'smtp') return null;
  if (!transporter) transporter = buildTransport();
  return transporter;
}

/**
 * Called once from server.js at startup. Never throws — a mail problem should
 * not stop the API from serving everything else, but it must be loud in the log.
 */
async function verifyTransport() {
  if (MODE === 'console') {
    console.log('  Mail: MAIL_TRANSPORT=console — OTP codes print to this terminal, no email sent.');
    return { ok: true, mode: 'console' };
  }

  try {
    const t = getTransport();
    await t.verify();
    console.log(`  Mail: SMTP verified — ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}`);
    return { ok: true, mode: 'smtp' };
  } catch (err) {
    console.error('  Mail: SMTP VERIFICATION FAILED — OTP emails will not be delivered.');
    console.error(`        host=${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587} user=${process.env.SMTP_USER || '(none)'}`);
    console.error(`        code=${err.code || 'n/a'} responseCode=${err.responseCode || 'n/a'}`);
    console.error(`        ${err.response || err.message}`);
    console.error('        Run "node scripts/test_smtp.js" for a full SMTP debug trace,');
    console.error('        or set MAIL_TRANSPORT=console to carry on without email.');
    return { ok: false, mode: 'smtp', error: err };
  }
}

function buildOtpEmail(otpCode, purpose) {
  const isSignup = purpose === 'SIGNUP';

  const subject = isSignup
    ? `Meridian — Verify your account (Code: ${otpCode})`
    : `Meridian — Reset your password (Code: ${otpCode})`;

  const titleText = isSignup ? 'Verify Your Account' : 'Reset Your Password';
  const subText = isSignup
    ? 'Thank you for choosing Meridian. Use the 6-digit verification code below to activate your account and start matching opportunities.'
    : 'We received a request to reset your Meridian password. Use the 6-digit code below to set a new password.';

  const ttl = Number(process.env.OTP_TTL_MINUTES || 10);

  const text = `${titleText}\n\n${subText}\n\nYour code: ${otpCode}\n\nThis code is valid for ${ttl} minutes. If you did not request this, you can ignore this email.\n\nMeridian Autonomous Career Suite`;

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${titleText}</title>
</head>
<body style="margin:0;padding:40px 20px;background-color:#070913;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#F8FAFC;">
  <div style="max-width:540px;margin:0 auto;background:#0D111F;border:1px solid rgba(255,255,255,0.1);border-radius:18px;padding:40px;">
    <div style="display:inline-block;width:44px;height:44px;line-height:44px;text-align:center;border-radius:12px;background:#6366F1;color:#ffffff;font-size:20px;font-weight:900;margin-bottom:24px;">M</div>
    <h1 style="font-size:24px;font-weight:800;color:#FFFFFF;margin:0 0 12px 0;">${titleText}</h1>
    <p style="font-size:14.5px;color:#94A3B8;line-height:1.6;margin:0 0 28px 0;">${subText}</p>
    <div style="background:rgba(99,102,241,0.1);border:1px solid rgba(99,102,241,0.3);border-radius:12px;padding:20px;text-align:center;margin:24px 0;">
      <div style="font-size:34px;font-weight:900;letter-spacing:8px;color:#6366F1;font-family:'Courier New',monospace;">${otpCode}</div>
    </div>
    <p style="font-size:13px;color:#64748B;margin:0;">This code is valid for <strong>${ttl} minutes</strong>. If you did not request this, you can safely ignore this email.</p>
    <div style="font-size:12px;color:#64748B;border-top:1px solid rgba(255,255,255,0.08);padding-top:20px;margin-top:32px;text-align:center;">
      Meridian Autonomous Career Suite &middot; Empowering Freelancers
    </div>
  </div>
</body>
</html>`;

  // Styles are inlined rather than kept in a <style> block because Gmail and
  // Outlook strip <style> from the document head.
  return { subject, html, text };
}

const emailService = {
  verifyTransport,

  /**
   * Send a branded OTP verification email.
   * Throws an Error with .statusCode = 502 if delivery fails, so the caller
   * can tell a mail failure apart from a validation failure.
   */
  async sendOtpEmail(toEmail, otpCode, purpose) {
    const { subject, html, text } = buildOtpEmail(otpCode, purpose);

    if (MODE === 'console') {
      const line = '─'.repeat(45);
      console.log(`\n┌${line}┐`);
      console.log(`│  MAIL_TRANSPORT=console — email NOT sent`.padEnd(46) + '│');
      console.log(`│  To:      ${toEmail}`.padEnd(46) + '│');
      console.log(`│  Purpose: ${purpose}`.padEnd(46) + '│');
      console.log(`│  OTP:     ${otpCode}`.padEnd(46) + '│');
      console.log(`└${line}┘\n`);
      return { mode: 'console', accepted: [toEmail] };
    }

    try {
      const info = await getTransport().sendMail({
        from: `"${FROM_NAME}" <${FROM_ADDRESS}>`,
        to: toEmail,
        subject,
        text, // plain-text alternative improves deliverability
        html,
      });
      console.log(`  Mail sent to ${toEmail} (${purpose}) — ${info.messageId}`);
      return info;
    } catch (err) {
      // Log the real SMTP diagnostics. The caller gets a clean message.
      console.error(
        `  Mail FAILED to ${toEmail} (${purpose}) — code=${err.code || 'n/a'} ` +
          `responseCode=${err.responseCode || 'n/a'}: ${err.response || err.message}`
      );

      let reason = 'We could not send the verification email. Please try again shortly.';
      if (err.code === 'EAUTH' || err.responseCode === 535) {
        reason = 'Email service authentication failed. Please contact support.';
      } else if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' || err.code === 'ESOCKET') {
        reason = 'Email service is unreachable. Please try again shortly.';
      }

      const wrapped = new Error(reason);
      wrapped.statusCode = 502;
      wrapped.cause = err;
      wrapped.smtpCode = err.code;
      throw wrapped;
    }
  },
};

module.exports = emailService;
