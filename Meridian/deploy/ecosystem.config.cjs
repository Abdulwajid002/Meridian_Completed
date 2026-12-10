/**
 * pm2 process definitions for Meridian.
 *
 *   pm2 start deploy/ecosystem.config.cjs
 *   pm2 save && pm2 startup        # survive a reboot
 *
 * Both services are started from one file so they can never drift apart —
 * the alternative is two systemd units that somebody updates one of.
 *
 * `.cjs` rather than `.js`: Backend/package.json does not set "type", but
 * the frontend's does, and pm2 resolves this file relative to the directory
 * it is run from. The explicit extension removes the ambiguity.
 */
module.exports = {
  apps: [
    {
      name: 'meridian-api',
      cwd: '/home/ubuntu/meridian/Backend',
      script: 'server.js',
      instances: 1,
      // Deliberately NOT cluster mode. The rate limiter keeps its counters
      // in process memory, so four workers would mean four separate
      // allowances and a user could make four times the intended number of
      // AI requests. Move to Redis before scaling this out.
      exec_mode: 'fork',
      env: { NODE_ENV: 'production' },
      max_memory_restart: '500M',
      error_file: '/home/ubuntu/logs/api-error.log',
      out_file: '/home/ubuntu/logs/api-out.log',
      time: true,
    },
    {
      name: 'meridian-ai',
      cwd: '/home/ubuntu/meridian/freelance-assistant-ai',
      script: 'main.py',
      interpreter: '/home/ubuntu/meridian/freelance-assistant-ai/venv/bin/python',
      instances: 1,
      exec_mode: 'fork',
      // spaCy and scikit-learn are loaded once at import. A restart costs a
      // few seconds of model loading, so the ceiling is generous — set it
      // too low and the service restarts in a loop under normal load.
      max_memory_restart: '900M',
      error_file: '/home/ubuntu/logs/ai-error.log',
      out_file: '/home/ubuntu/logs/ai-out.log',
      time: true,
    },
  ],
};
