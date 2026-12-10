/**
 * Rate limiting for authentication endpoints.
 *
 * The original code had none, anywhere. Combined with an OTP that had no
 * attempt counter, a 6-digit code inside a 10-minute window could be
 * brute-forced with a simple loop. It also meant the OTP endpoints could be
 * used to send unlimited email through the configured account, which gets a
 * sender throttled or blocked — a likely contributor to the original SMTP
 * problem.
 *
 * Implemented in-process with no dependency, so `npm install` needs nothing
 * new. A single-host demonstration deployment is explicitly in scope per the
 * proposal (section 6, "out of scope: a production, horizontally-scaled
 * multi-tenant deployment"), so an in-memory store is adequate. If this ever
 * runs behind more than one Node process, move the counters to Redis or
 * swap in express-rate-limit with a shared store.
 */

const buckets = new Map();

// Drop expired buckets every 5 minutes so the map cannot grow without bound.
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, 5 * 60 * 1000);

// Do not hold the event loop open just for the sweeper.
if (sweeper.unref) sweeper.unref();

function clientKey(req) {
  // On an authenticated route, limit per ACCOUNT rather than per IP.
  //
  // Keying by IP there is wrong twice over: a whole campus behind one NAT
  // shares a single quota, while one user on mobile data gets a fresh quota
  // every time their address changes. It also made the test suite
  // non-repeatable — consecutive runs created new users but kept hitting the
  // same IP bucket, so the job-sync limit tripped on the second run.
  if (req.user && req.user.user_id) {
    return `u:${req.user.user_id}`;
  }

  // Unauthenticated routes (login, OTP) have no account yet, so fall back to
  // IP plus the submitted email. Including the email stops one attacker from
  // locking out every user behind a shared campus NAT, while still limiting
  // guessing against a single account.
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const email = (req.body && typeof req.body.email === 'string' ? req.body.email : '')
    .trim()
    .toLowerCase();
  return `${ip}|${email}`;
}

/**
 * @param {object}  options
 * @param {number}  options.windowMs  Window length in milliseconds.
 * @param {number}  options.max       Requests allowed per window.
 * @param {string}  options.message   Response message when exceeded.
 */
function rateLimit({ windowMs, max, message }) {
  return function rateLimiter(req, res, next) {
    const key = `${req.baseUrl}${req.path}|${clientKey(req)}`;
    const now = Date.now();

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;

    const remaining = Math.max(0, max - bucket.count);
    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', remaining);
    res.setHeader('RateLimit-Reset', Math.ceil((bucket.resetAt - now) / 1000));

    if (bucket.count > max) {
      const retryAfter = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader('Retry-After', retryAfter);
      return res.status(429).json({
        success: false,
        message: message || `Too many requests. Please try again in ${retryAfter} seconds.`,
      });
    }

    return next();
  };
}

/** Login: 10 attempts per 15 minutes. */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many login attempts. Please try again in a few minutes.',
});

/** Requesting an OTP: 5 per hour. Each one sends a real email. */
const otpRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: 'Too many verification codes requested. Please try again later.',
});

/**
 * Verifying an OTP: 10 per 15 minutes, on top of the per-code attempt counter
 * in authService. The counter stops guessing against one code; this stops an
 * attacker cycling through fresh codes.
 */
const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many verification attempts. Please request a new code.',
});

/** General API ceiling: 300 requests per 15 minutes. */
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
});

module.exports = {
  rateLimit,
  loginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  generalLimiter,
};
