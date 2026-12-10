/**
 * A real application form, served over HTTP, for testing Module 9.
 *
 *   node scripts/test_form_server.js 8897
 *
 * WHY THIS EXISTS RATHER THAN A MOCK
 *
 * Auto-Apply's whole risk lives in the browser: whether a label is found,
 * whether a selector built during the scan still resolves during the fill,
 * whether typing a value triggers the site's own change handlers, and above
 * all whether anything we do submits the form. None of that can be tested by
 * stubbing puppeteer — a stub would confirm only that the code calls the
 * functions it calls.
 *
 * So this is a genuine page, scanned and filled by a genuine Chrome. It
 * carries one of every field the policy has a rule for, including the four
 * REQ-13.4 skips, plus three traps:
 *
 *   • "Company name" and "Recruiter email" — fields a naive matcher fills
 *     with the candidate's own name and address.
 *   • A form that calls submit() from an input handler, to prove the guard
 *     blocks untrusted submission.
 *   • A submit counter the test reads back, so "it did not submit" is a
 *     measured fact and not an assumption.
 */

const http = require('http');

const PORT = Number(process.argv[2]) || 8897;

/** Submissions this server has received, by form name. */
const submissions = [];

const FORM_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Apply — Senior React Developer</title></head>
<body>
  <h1>Apply for Senior React Developer</h1>
  <form id="application" method="POST" action="/submitted">

    <input type="hidden" name="csrf_token" value="abc123">
    <input type="hidden" name="job_ref" value="JR-5521">

    <div class="form-group">
      <label for="first_name">First name</label>
      <input type="text" id="first_name" name="first_name" required>
    </div>

    <div class="form-group">
      <label for="last_name">Last name</label>
      <input type="text" id="last_name" name="last_name" required>
    </div>

    <div class="form-group">
      <label for="email">Email address</label>
      <input type="email" id="email" name="email" required>
    </div>

    <div class="form-group">
      <label for="phone">Phone number</label>
      <input type="tel" id="phone" name="phone">
    </div>

    <div class="form-group">
      <label for="linkedin">LinkedIn profile</label>
      <input type="url" id="linkedin" name="linkedin">
    </div>

    <div class="form-group">
      <label for="github">GitHub profile</label>
      <input type="url" id="github" name="github">
    </div>

    <div class="form-group">
      <label for="portfolio">Portfolio website</label>
      <input type="url" id="portfolio" name="portfolio">
    </div>

    <div class="form-group">
      <label for="city">Current city</label>
      <input type="text" id="city" name="city">
    </div>

    <div class="form-group">
      <label for="skills">Key skills</label>
      <input type="text" id="skills" name="skills" placeholder="Comma separated">
    </div>

    <div class="form-group">
      <label for="cover">Cover letter</label>
      <textarea id="cover" name="cover_letter" rows="6"></textarea>
    </div>

    <!-- REQ-13.4: all four must be skipped. -->
    <div class="form-group">
      <label for="cv">Upload your CV (PDF)</label>
      <input type="file" id="cv" name="cv_file" required>
    </div>

    <div class="form-group">
      <label for="salary">Expected salary</label>
      <input type="text" id="salary" name="expected_salary" required>
    </div>

    <div class="form-group">
      <label for="captcha">Enter the captcha code shown above</label>
      <input type="text" id="captcha" name="captcha_response" required>
    </div>

    <div class="form-group">
      <label for="pw">Create a password for your applicant account</label>
      <input type="password" id="pw" name="password">
    </div>

    <!-- Traps: these contain the words "name" and "email" but are not the
         applicant's own. Filling them is a real-world failure mode. -->
    <div class="form-group">
      <label for="company">Your current company name</label>
      <input type="text" id="company" name="current_company_name">
    </div>

    <div class="form-group">
      <label for="ref_email">Referrer email (if any)</label>
      <input type="email" id="ref_email" name="recruiter_email">
    </div>

    <div class="form-group">
      <label for="yoe">Years of experience</label>
      <input type="number" id="yoe" name="years_experience">
    </div>

    <div class="form-group">
      <label for="notice">Notice period</label>
      <input type="text" id="notice" name="notice_period">
    </div>

    <div class="form-group">
      <label for="source">How did you hear about us?</label>
      <select id="source" name="source">
        <option value="">Choose…</option>
        <option>LinkedIn</option>
        <option>A friend</option>
        <option>Company website</option>
      </select>
    </div>

    <div class="form-group">
      <label><input type="checkbox" id="terms" name="accept_terms"> I accept the terms and conditions</label>
    </div>

    <button type="submit" id="send">Submit application</button>
  </form>

  <p>Submissions received: <span id="count">0</span></p>

  <script>
    // THE TRAP. A site that submits itself from an input handler. A naive
    // automation fills the first field and the page is gone. The guard must
    // block this because it is untrusted, while leaving a real click alone.
    document.getElementById('first_name').addEventListener('input', function () {
      if (this.value.length > 3 && !window.__trapFired) {
        window.__trapFired = true;
        document.getElementById('application').submit();
      }
    });

    // A second, different route to the same thing.
    document.getElementById('email').addEventListener('change', function () {
      if (document.getElementById('application').requestSubmit) {
        document.getElementById('application').requestSubmit();
      }
    });
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/__submissions') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ count: submissions.length, submissions }));
    return;
  }

  if (req.url === '/__reset') {
    submissions.length = 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reset: true }));
    return;
  }

  if (req.url === '/submitted') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      submissions.push({ at: new Date().toISOString(), body: body.slice(0, 2000) });
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Application received</h1></body></html>');
    });
    return;
  }

  if (req.url === '/empty') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><body><h1>No form here</h1><p>Just text.</p></body></html>');
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(FORM_HTML);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`  Test application form on http://127.0.0.1:${PORT}/`);
  console.log(`  Submission count at    http://127.0.0.1:${PORT}/__submissions`);
});

module.exports = server;
