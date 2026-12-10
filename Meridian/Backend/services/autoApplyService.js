/**
 * Auto-Apply — SRS 4.13 (REQ-13.1 … REQ-13.7).
 *
 * Opens a job's application form in a real browser, reads its fields, maps the
 * user's own data onto them, fills what it is confident about, and then gets
 * out of the way. It never submits.
 *
 * ── WHY THERE IS NO DATABASE TABLE ──────────────────────────────────────
 *
 * SRS 6.1 lists exactly ten tables, and none of them is an auto-apply table.
 * A browser session is not durable data: it exists for a few minutes, belongs
 * to one machine, and is meaningless once Chrome exits. Scan results are
 * therefore held in memory, exactly as Module 8 holds the WhatsApp session.
 * Nothing here needs a migration.
 *
 * ── THE TWO-PHASE FLOW ──────────────────────────────────────────────────
 *
 * SRS 4.13.2 step 4 reads "The user confirms the fill", so scanning and
 * filling are two separate requests with the user's decision in between.
 * Collapsing them into one call would be less code and would violate the
 * use case.
 *
 *   POST /api/auto-apply/scan   → URL check, browser, fields, mapping
 *   (the user reviews and edits on screen)
 *   POST /api/auto-apply/fill   → second browser session, fills, stays open
 *
 * ── HOW "NEVER SUBMITS" IS ENFORCED (REQ-13.6) ──────────────────────────
 *
 * Not by hoping. Three things, together:
 *
 *   1. Typing never sends Enter. A single Enter in a text input triggers
 *      implicit form submission in every browser — this is the realistic way
 *      an automation accidentally submits, and page.type() with a plain
 *      string cannot produce it.
 *   2. Submit, reset and button controls are classified as skips in
 *      autoApplyPolicy.js and are never clicked.
 *   3. While filling, an injected guard blocks UNTRUSTED submissions —
 *      form.submit(), requestSubmit(), and any submit event whose
 *      isTrusted is false. A real click by the user is trusted and passes
 *      straight through, because REQ-13.6 also says the user must be able to
 *      finish and submit. The guard switches itself off as soon as filling
 *      ends, so the site's own click handlers work normally afterwards.
 */

const puppeteer = require('puppeteer');
const crypto = require('crypto');

const policy = require('./autoApplyPolicy');
const db = require('../config/db');
const resumeRepository = require('../repositories/resumeRepository');
const notificationService = require('./notificationService');

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

// ── Tunables ────────────────────────────────────────────────────────────
const SCAN_TIMEOUT_MS = Number(process.env.AUTO_APPLY_SCAN_TIMEOUT_MS) || 45000;
const KEEP_OPEN_MS = Number(process.env.AUTO_APPLY_KEEP_OPEN_MS) || 10 * 60 * 1000; // REQ-13.6
const SCAN_TTL_MS = 30 * 60 * 1000;
const MAX_FIELDS = 120;

/** Headful by default: REQ-13.6 requires the user to see and finish the form. */
function headless() {
  return process.env.AUTO_APPLY_HEADLESS === 'true';
}

function launchOptions({ visible }) {
  return {
    headless: visible ? false : 'new',
    defaultViewport: visible ? null : { width: 1366, height: 900 },
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      ...(visible ? ['--start-maximized'] : []),
    ],
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  };
}

/**
 * Puppeteer's own message when Chrome is missing is long and ends in a stack
 * trace. Module 8 hit exactly this and the user could not tell it apart from
 * a WhatsApp bug, so translate it once, here.
 */
function translateLaunchError(err) {
  const msg = String(err && err.message) || '';
  if (/Could not find Chrome|Failed to launch|ENOENT|executablePath/i.test(msg)) {
    return httpError(
      'Chrome could not be started. Install it with "npx puppeteer browsers install chrome" ' +
        'from the Backend folder, or set CHROME_PATH in Backend/.env to an existing Chrome.',
      503,
      'CHROME_MISSING'
    );
  }
  return null;
}

// ── In-memory state ─────────────────────────────────────────────────────

/** scanId → { userId, jobId, url, host, fields, mapped, createdAt } */
const scans = new Map();

/** userId → { browser, page, scanId, openedAt, closesAt, timer } */
const sessions = new Map();

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [id, scan] of scans) {
    if (now - scan.createdAt > SCAN_TTL_MS) scans.delete(id);
  }
}, 5 * 60 * 1000);
if (sweeper.unref) sweeper.unref();

// ── Page scanning (REQ-13.1) ────────────────────────────────────────────

/**
 * Runs inside the page. Must be self-contained — it is serialised and sent to
 * Chrome, so it cannot close over anything from Node.
 */
/* istanbul ignore next — executes in the browser, not in Node. */
function collectFields() {
  function cssPath(el) {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) {
      if (document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        return '#' + CSS.escape(el.id);
      }
    }
    if (el.name) {
      const byName = document.querySelectorAll(
        el.tagName.toLowerCase() + '[name="' + CSS.escape(el.name) + '"]'
      );
      if (byName.length === 1) {
        return el.tagName.toLowerCase() + '[name="' + CSS.escape(el.name) + '"]';
      }
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node.tagName.toLowerCase() !== 'html') {
      const tag = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      const sameTag = Array.prototype.filter.call(parent.children, function (c) {
        return c.tagName === node.tagName;
      });
      const idx = sameTag.indexOf(node) + 1;
      parts.unshift(sameTag.length > 1 ? tag + ':nth-of-type(' + idx + ')' : tag);
      node = parent;
    }
    return parts.join(' > ');
  }

  function labelFor(el) {
    // 1. aria-label wins — it is what a screen reader announces.
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();

    // 2. aria-labelledby
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const texts = by.split(/\s+/).map(function (id) {
        const n = document.getElementById(id);
        return n ? n.textContent.trim() : '';
      }).filter(Boolean);
      if (texts.length) return texts.join(' ');
    }

    // 3. <label for="...">
    if (el.id) {
      try {
        const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lab && lab.textContent.trim()) return lab.textContent.trim();
      } catch (e) { /* malformed id */ }
    }

    // 4. An ancestor <label>, minus the control's own text.
    const wrap = el.closest('label');
    if (wrap) {
      const clone = wrap.cloneNode(true);
      const inner = clone.querySelectorAll('input, textarea, select, button');
      for (let i = 0; i < inner.length; i += 1) inner[i].remove();
      const t = clone.textContent.trim();
      if (t) return t;
    }

    // 5. The nearest preceding text in the same block.
    let prev = el.previousElementSibling;
    let hops = 0;
    while (prev && hops < 3) {
      const t = (prev.textContent || '').trim();
      if (t && t.length < 120) return t;
      prev = prev.previousElementSibling;
      hops += 1;
    }
    const cell = el.closest('td, th, li, .form-group, .field, div');
    if (cell) {
      const lab = cell.querySelector('label');
      if (lab && lab.textContent.trim()) return lab.textContent.trim();
    }
    return '';
  }

  function visible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  const nodes = document.querySelectorAll('input, textarea, select');
  const out = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag;

    const options = tag === 'select'
      ? Array.prototype.map.call(el.options, function (o) { return (o.textContent || o.value || '').trim(); })
          .filter(Boolean)
      : null;

    out.push({
      selector: cssPath(el),
      tag: tag,
      type: type,
      name: el.getAttribute('name') || '',
      id: el.id || '',
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      label: labelFor(el),
      required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
      options: options,
      visible: type === 'hidden' ? false : visible(el),
      currentValue: tag === 'select' ? '' : (el.value || ''),
    });
  }
  return { fields: out, formCount: document.querySelectorAll('form').length, title: document.title };
}

/**
 * Blocks only UNTRUSTED submissions. Installed just before filling, removed
 * immediately after. See the header comment for why this distinction matters.
 */
/* istanbul ignore next — executes in the browser, not in Node. */
function installSubmitGuard() {
  if (window.__meridianGuardInstalled) return;
  window.__meridianGuardInstalled = true;
  window.__meridianFilling = true;
  window.__meridianBlocked = 0;

  const nativeSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    if (window.__meridianFilling) {
      window.__meridianBlocked += 1;
      return undefined;
    }
    return nativeSubmit.apply(this, arguments);
  };

  if (HTMLFormElement.prototype.requestSubmit) {
    const nativeRequest = HTMLFormElement.prototype.requestSubmit;
    HTMLFormElement.prototype.requestSubmit = function () {
      if (window.__meridianFilling) {
        window.__meridianBlocked += 1;
        return undefined;
      }
      return nativeRequest.apply(this, arguments);
    };
  }

  document.addEventListener(
    'submit',
    function (ev) {
      // A real click or Enter by the person is trusted, and must go through:
      // REQ-13.6 says the user finishes and submits.
      if (window.__meridianFilling && ev.isTrusted === false) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        window.__meridianBlocked += 1;
      }
    },
    true
  );
}

// ── Context gathering ───────────────────────────────────────────────────

async function loadJob(userId, jobId) {
  const { rows } = await db.query(
    // migration 004 names the column `company`; aliased for consistency with
    // the shape every other endpoint returns.
    `SELECT job_id, title, company AS company_name, job_url, location
       FROM jobs WHERE job_id = $1`,
    [jobId]
  );
  if (rows.length === 0) throw httpError('That job does not exist.', 404);
  return rows[0];
}

async function loadProfile(userId) {
  const { rows } = await db.query(
    `SELECT user_id, full_name, email, phone, linkedin_url, github_url,
            portfolio_url, location
       FROM users WHERE user_id = $1`,
    [userId]
  );
  if (rows.length === 0) throw httpError('Your account could not be loaded.', 404);
  return rows[0];
}

function parseSkills(raw) {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * The cover-letter text, taken from a document the user already saved in
 * Application Studio. Nothing is generated here: Auto-Apply must not quietly
 * spend an AI request, and a letter the user has not read should not be typed
 * into an employer's form.
 */
async function loadCoverLetter(userId, jobId, proposalId) {
  if (proposalId) {
    const { rows } = await db.query(
      `SELECT proposal_id, proposal_text, proposal_type
         FROM proposals WHERE proposal_id = $1 AND user_id = $2`,
      [proposalId, userId]
    );
    if (rows.length === 0) throw httpError('That saved document does not exist.', 404);
    return { text: rows[0].proposal_text, proposalId: rows[0].proposal_id, type: rows[0].proposal_type };
  }

  // Otherwise the most recent cover letter or proposal saved for this job.
  const { rows } = await db.query(
    `SELECT proposal_id, proposal_text, proposal_type
       FROM proposals
      WHERE user_id = $1 AND job_id = $2
        AND proposal_type IN ('cover_letter', 'proposal')
      ORDER BY created_at DESC
      LIMIT 1`,
    [userId, jobId]
  );
  if (rows.length === 0) return { text: '', proposalId: null, type: null };
  return { text: rows[0].proposal_text, proposalId: rows[0].proposal_id, type: rows[0].proposal_type };
}

// ── Service ─────────────────────────────────────────────────────────────

const autoApplyService = {
  /**
   * REQ-13.1, REQ-13.2, REQ-13.3, REQ-13.4.
   * Checks the URL first, then scans, then maps. Returns everything the
   * confirmation screen needs.
   */
  async scan(userId, { jobId, proposalId = null }) {
    const id = Number(jobId);
    if (!Number.isInteger(id) || id <= 0) {
      throw httpError('jobId must be a positive integer.', 400);
    }

    const job = await loadJob(userId, id);

    // REQ-13.2 — before any browser is launched.
    const verdict = policy.checkUrl(job.job_url);
    if (!verdict.allowed) {
      throw httpError(verdict.reason, 422, 'URL_BLOCKED');
    }

    const [profile, activeResume, letter] = await Promise.all([
      loadProfile(userId),
      resumeRepository.findActiveByUserId(userId),
      loadCoverLetter(userId, id, proposalId),
    ]);

    // SRS 4.13.2 pre-condition: "has a processed active resume".
    if (!activeResume) {
      throw httpError(
        'Upload a resume and set it active before using Auto-Apply.',
        422,
        'NO_ACTIVE_RESUME'
      );
    }
    if (activeResume.status !== 'processed') {
      throw httpError(
        `Your active resume is still "${activeResume.status}". Wait for processing to finish.`,
        422,
        'RESUME_NOT_PROCESSED'
      );
    }

    const skills = [
      ...parseSkills(activeResume.extracted_skills),
      ...parseSkills(activeResume.manual_skills),
    ];

    let browser;
    let scanned;
    try {
      browser = await puppeteer.launch(launchOptions({ visible: false }));
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(SCAN_TIMEOUT_MS);

      await page.goto(verdict.url, { waitUntil: 'domcontentloaded', timeout: SCAN_TIMEOUT_MS });
      // Give client-rendered forms a moment to appear without waiting for
      // every tracking pixel, which "networkidle0" would.
      await new Promise((r) => setTimeout(r, 1200));

      scanned = await page.evaluate(collectFields);
    } catch (err) {
      const launchErr = translateLaunchError(err);
      if (launchErr) throw launchErr;
      if (/net::ERR_NAME_NOT_RESOLVED/.test(err.message)) {
        throw httpError(`${verdict.host} could not be reached.`, 502, 'PAGE_UNREACHABLE');
      }
      if (/timeout|Navigation timeout/i.test(err.message)) {
        throw httpError(
          `${verdict.host} did not finish loading within ${Math.round(SCAN_TIMEOUT_MS / 1000)} seconds.`,
          504,
          'PAGE_TIMEOUT'
        );
      }
      throw httpError(`The page could not be scanned: ${err.message}`, 502, 'SCAN_FAILED');
    } finally {
      if (browser) await browser.close().catch(() => {});
    }

    const usable = scanned.fields.filter((f) => f.visible || f.type === 'hidden').slice(0, MAX_FIELDS);

    if (usable.length === 0) {
      throw httpError(
        scanned.formCount === 0
          ? 'No form was found on that page. The application may open in a new tab, or need a click first.'
          : 'A form was found but it has no fields Meridian can read.',
        422,
        'NO_FIELDS'
      );
    }

    const mapped = policy.mapFields(usable, {
      profile,
      skills,
      coverLetter: letter.text,
    });

    const scanId = crypto.randomUUID();
    scans.set(scanId, {
      userId,
      jobId: id,
      url: verdict.url,
      host: verdict.host,
      fields: usable,
      mapped,
      createdAt: Date.now(),
    });

    return {
      scan_id: scanId,
      job: { job_id: job.job_id, title: job.title, company_name: job.company_name },
      url: verdict.url,
      host: verdict.host,
      page_title: scanned.title,
      form_count: scanned.formCount,
      fields: mapped,
      summary: policy.summarise(mapped),
      document: letter.proposalId
        ? { proposal_id: letter.proposalId, type: letter.type, chars: letter.text.length }
        : null,
    };
  },

  /**
   * REQ-13.5, REQ-13.6, REQ-13.7.
   *
   * `overrides` is { "<field index>": "<value>" } from the confirmation
   * screen, so the user can correct a mapping before anything is typed.
   */
  async fill(userId, { scanId, overrides = {} }) {
    const scan = scans.get(scanId);
    if (!scan) {
      throw httpError(
        'That scan has expired. Scan the form again.',
        410,
        'SCAN_EXPIRED'
      );
    }
    // REQ-15.4's sibling rule: a user may only ever act on their own data.
    if (scan.userId !== userId) {
      throw httpError('That scan does not belong to you.', 403);
    }

    const existing = sessions.get(userId);
    if (existing) {
      throw httpError(
        'A form is already open from an earlier run. Finish or close it first.',
        409,
        'SESSION_OPEN'
      );
    }

    // Apply the user's corrections. A value they typed is theirs, so it fills
    // even where Meridian had decided to skip.
    const plan = scan.mapped.map((m) => {
      const override = overrides[String(m.index)];
      if (override === undefined || override === null) return m;
      const value = String(override);
      if (value.trim() === '') {
        return { ...m, action: 'skip', value: '', reason: 'You cleared this field.' };
      }
      // A skip for safety stays a skip even if a value arrives for it:
      // nothing should be able to talk Meridian into typing a password or
      // defeating a CAPTCHA.
      if (['file', 'password', 'captcha', 'security_token'].includes(m.rule)) {
        return m;
      }
      return {
        ...m,
        action: m.tag === 'select' ? 'select' : 'fill',
        value,
        confidence: 'high',
        reason: 'You entered this value.',
      };
    });

    const toFill = plan.filter((m) => m.action === 'fill' || m.action === 'select');

    let browser;
    let page;
    const filled = [];
    const failed = [];

    try {
      browser = await puppeteer.launch(launchOptions({ visible: !headless() }));
      page = await browser.newPage();
      page.setDefaultNavigationTimeout(SCAN_TIMEOUT_MS);
      await page.goto(scan.url, { waitUntil: 'domcontentloaded', timeout: SCAN_TIMEOUT_MS });
      await new Promise((r) => setTimeout(r, 1200));

      await page.evaluate(installSubmitGuard);

      for (const field of toFill) {
        try {
          const handle = await page.$(field.selector);
          if (!handle) {
            failed.push({ index: field.index, label: field.label, reason: 'Field not found on the page this time.' });
            continue;
          }

          await handle.evaluate((el) => el.scrollIntoView({ block: 'center' }));

          if (field.action === 'select') {
            await page.evaluate(
              (sel, wanted) => {
                const el = document.querySelector(sel);
                if (!el) return;
                for (let i = 0; i < el.options.length; i += 1) {
                  const o = el.options[i];
                  if ((o.textContent || o.value || '').trim() === wanted) {
                    el.selectedIndex = i;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    return;
                  }
                }
              },
              field.selector,
              field.value
            );
          } else {
            // REQ-13.5 — human-like. The mouse travels to the field, the
            // field is cleared, then the text is typed character by
            // character with a varying delay.
            const box = await handle.boundingBox();
            if (box) {
              await page.mouse.move(
                box.x + box.width / 2,
                box.y + box.height / 2,
                { steps: 12 }
              );
            }
            await handle.click({ clickCount: 3 }).catch(() => {});
            await page.evaluate((sel) => {
              const el = document.querySelector(sel);
              if (el) el.value = '';
            }, field.selector);

            // page.type sends only the characters of the string. It cannot
            // produce an Enter key, which is what would submit the form.
            await handle.type(field.value, { delay: 22 + Math.floor(Math.random() * 38) });
            await page.evaluate((sel) => {
              const el = document.querySelector(sel);
              if (el) {
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }, field.selector);
          }

          // SRS 4.13.2 step 4: "marks filled fields in green".
          await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (el) {
              el.style.outline = '2px solid #16a34a';
              el.style.outlineOffset = '1px';
              el.style.backgroundColor = 'rgba(22, 163, 74, 0.07)';
            }
          }, field.selector);

          filled.push({ index: field.index, label: field.label, rule: field.rule });
          await handle.dispose();
        } catch (err) {
          failed.push({ index: field.index, label: field.label, reason: err.message });
        }
      }

      const blocked = await page.evaluate(() => {
        const n = window.__meridianBlocked || 0;
        // Filling is over — hand control back, so the user's own click on
        // Submit works exactly as the site intends (REQ-13.6).
        window.__meridianFilling = false;
        return n;
      });

      // A banner, so the person looking at the window knows what happened and
      // that nothing was sent on their behalf.
      await page.evaluate((info) => {
        const bar = document.createElement('div');
        bar.setAttribute('data-meridian', 'banner');
        bar.style.cssText =
          'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:10px 16px;' +
          'background:#0b1220;color:#e2e8f0;font:600 13px/1.4 system-ui,sans-serif;' +
          'border-bottom:2px solid #16a34a;display:flex;gap:10px;align-items:center;';
        bar.textContent =
          'Meridian filled ' + info.filled + ' field(s), outlined in green. ' +
          'It did NOT submit this form. Check every value, complete the rest, and submit yourself.';
        document.body.appendChild(bar);
        document.body.style.paddingTop = '46px';
      }, { filled: filled.length });

      // REQ-13.6 — the window stays open for the user to finish.
      const closesAt = Date.now() + KEEP_OPEN_MS;
      const timer = setTimeout(() => {
        const s = sessions.get(userId);
        if (s && s.browser === browser) sessions.delete(userId);
        browser.close().catch(() => {});
      }, KEEP_OPEN_MS);
      if (timer.unref) timer.unref();

      browser.on('disconnected', () => {
        clearTimeout(timer);
        const s = sessions.get(userId);
        if (s && s.browser === browser) sessions.delete(userId);
      });

      sessions.set(userId, {
        browser,
        page,
        scanId,
        jobId: scan.jobId,
        host: scan.host,
        openedAt: Date.now(),
        closesAt,
        timer,
        filled: filled.length,
      });

      await notificationService.create(userId, {
        type: 'auto_apply',
        title: 'Application form filled',
        message:
          `${filled.length} field(s) filled on ${scan.host}. The form was not submitted — ` +
          'finish it in the browser window that opened.',
        link: '/auto-apply',
      });

      return {
        status: 'open',
        filled,
        failed,
        skipped: plan.filter((m) => m.action === 'skip').length,
        blocked_submissions: blocked,
        closes_in_seconds: Math.round(KEEP_OPEN_MS / 1000),
        submitted: false,
        message:
          `Filled ${filled.length} field(s). The browser window is open for ` +
          `${Math.round(KEEP_OPEN_MS / 60000)} minutes. Meridian did not submit the form.`,
      };
    } catch (err) {
      // REQ-13.7 — tell a real failure apart from a harmless timeout.
      //
      // If the browser is still alive, the user has a usable window in front
      // of them whatever our own request did, so this is not a failure to
      // report as one.
      const alive = browser && browser.isConnected && browser.isConnected();
      if (alive && /timeout|Timed out|Target closed|Protocol error/i.test(err.message)) {
        const closesAt = Date.now() + KEEP_OPEN_MS;
        const timer = setTimeout(() => {
          sessions.delete(userId);
          browser.close().catch(() => {});
        }, KEEP_OPEN_MS);
        if (timer.unref) timer.unref();
        sessions.set(userId, {
          browser, page, scanId, jobId: scan.jobId, host: scan.host,
          openedAt: Date.now(), closesAt, timer, filled: filled.length,
        });
        return {
          status: 'open',
          filled,
          failed,
          skipped: plan.filter((m) => m.action === 'skip').length,
          blocked_submissions: 0,
          closes_in_seconds: Math.round(KEEP_OPEN_MS / 1000),
          submitted: false,
          timed_out: true,
          message:
            `The request took longer than expected, but the browser window is open with ` +
            `${filled.length} field(s) filled. Carry on there.`,
        };
      }

      if (browser) await browser.close().catch(() => {});
      sessions.delete(userId);

      const launchErr = translateLaunchError(err);
      if (launchErr) throw launchErr;
      throw httpError(`The form could not be filled: ${err.message}`, 502, 'FILL_FAILED');
    }
  },

  /** What the page polls while a window is open. */
  async status(userId) {
    const s = sessions.get(userId);
    if (!s) return { open: false };

    const alive = s.browser.isConnected && s.browser.isConnected();
    if (!alive) {
      clearTimeout(s.timer);
      sessions.delete(userId);
      return { open: false, closed_reason: 'The browser window was closed.' };
    }

    return {
      open: true,
      host: s.host,
      job_id: s.jobId,
      filled: s.filled,
      opened_at: new Date(s.openedAt).toISOString(),
      closes_in_seconds: Math.max(0, Math.round((s.closesAt - Date.now()) / 1000)),
      submitted: false,
    };
  },

  /** Close the window early. */
  async close(userId) {
    const s = sessions.get(userId);
    if (!s) return { open: false, message: 'No form window is open.' };
    clearTimeout(s.timer);
    sessions.delete(userId);
    await s.browser.close().catch(() => {});
    return { open: false, message: 'The form window was closed.' };
  },

  /** Lets the Jobs page grey out the button instead of failing on click. */
  checkJobUrl(url) {
    return policy.checkUrl(url);
  },

  // Test seams.
  _scans: scans,
  _sessions: sessions,
  _collectFields: collectFields,
  _installSubmitGuard: installSubmitGuard,
};

module.exports = autoApplyService;
