/**
 * Centralised error handling.
 *
 * WHAT CHANGED AND WHY
 *
 * The old handler inferred the status code from res.statusCode, which meant
 * every controller had to remember to call res.status(err.statusCode) before
 * next(err). This reads the code off the error itself, so a service can throw
 * a 409 and have it arrive as a 409 without controller cooperation.
 *
 * It also logs the error server-side. Previously a 500 was returned to the
 * client with a stack trace and nothing was written to the log, so the real
 * cause of a failure — a dead SMTP connection, say — was invisible in the
 * terminal where you would actually look for it.
 */

const errorHandler = (err, req, res, next) => {
  const statusCode =
    err.statusCode || err.status || (res.statusCode && res.statusCode !== 200 ? res.statusCode : 500);

  // Every 5xx is a real fault worth seeing in the terminal. 4xx are the
  // client's problem and would just be noise.
  if (statusCode >= 500) {
    console.error(`\n  ${req.method} ${req.originalUrl} -> ${statusCode}`);
    console.error(`  ${err.message}`);
    if (err.cause) {
      console.error(`  caused by: ${err.cause.message} (code=${err.cause.code || 'n/a'})`);
    }
    if (err.stack) console.error(err.stack.split('\n').slice(1, 6).join('\n'));
    console.error('');
  }

  const body = {
    success: false,
    message: err.message || 'Internal Server Error',
  };

  // SRS 5.3: "In production mode, the error responses shall not show stack
  // traces." Note the inverted default: anything other than an explicit
  // 'development' is treated as production, so a missing NODE_ENV cannot leak.
  if (process.env.NODE_ENV === 'development' && err.stack) {
    body.stack = err.stack;
  }

  res.status(statusCode).json(body);
};

const notFound = (req, res, next) => {
  const error = new Error(`Not Found - ${req.originalUrl}`);
  error.statusCode = 404;
  next(error);
};

module.exports = { errorHandler, notFound };
