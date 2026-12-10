# Meridian — Corrections and modules delivered (Modules 0–8)

Audit date: 2026-11-28. Modules 4 and 5 added 2026-11-30, Module 6 on
2026-12-01, Modules 7 and 8 on 2026-12-02. Every change below was verified against a
live PostgreSQL 16 database with all services running.

**818 automated tests pass, 0 fail** across nine suites:

| Suite | Covers | Result |
|---|---|---|
| `Backend/scripts/test_otp_flows.js` | Modules 0–3 — auth, OTP, routing | 27 passed, 1 skipped |
| `Backend/scripts/test_resume_flows.js` | Module 2 — upload, parsing, access control | 39 passed |
| `Backend/scripts/test_jobs_flows.js` | Modules 4–5 — discovery and matching | 46 passed, 3 skipped |
| `Backend/scripts/test_studio_flows.js` | Module 6 — Application Studio | 112 passed |
| `Backend/scripts/test_email_flows.js` | Module 7 — Communication Hub | 174 passed |
| `Backend/scripts/test_whatsapp_flows.js` | Module 8 — WhatsApp job leads | 83 passed |
| `freelance-assistant-ai/test_config.py` | Environment and config safety | 43 passed |
| `freelance-assistant-ai/test_prompts.py` | Grounding, ATS formatting, PDFs, lead extraction | 211 passed |
| `freelance-assistant-ai/test_gateway.py` | LLM fallback chain | 83 passed |

Modules 9 and 10 have **not** been started.

## Module 0 — Repo hygiene and schema recovery

**New files**

| File | Purpose |
|---|---|
| `.gitignore` | Excludes `.env`, `node_modules`, `dist`, `uploads`, `__pycache__`. There was no `.gitignore` anywhere before. |
| `Backend/migrations/001…010_*.sql` | The schema for all 10 tables. Previously only `email_otps` had a script, so 9 tables existed nowhere in the repo. |
| `Backend/scripts/migrate.js` | Applies migrations in order inside transactions, records them in `schema_migrations`, skips what is already applied. Satisfies SRS 5.4 and 6.1. |
| `README.md` | The setup guide SRS 2.6 requires: every environment variable, commands for all services. |
| `freelance-assistant-ai/.env.example` | Did not exist. |
| `freelance-ai-frontend/.env.example` | Did not exist. |

**Changed**

- `Backend/.env.example` — added the missing `EMAIL_*`/`SMTP_*` and
  `INTERNAL_API_KEY` entries. A teammate copying the old file got a backend
  that could not send mail, with no hint why.
- `freelance-assistant-ai/requirements.txt` — added **`spacy`** (imported by
  the code but never installed, so the NLP pass silently never ran),
  `scikit-learn` and `numpy` for Module 5.
- Deleted `Backend/scripts/migrate_otps.js`, superseded by `003_email_otps.sql`.
- Removed the committed CV from `Backend/uploads/` and the committed `dist/`.

**Schema additions beyond a straight recovery**

- `resumes.manual_skills` — REQ-4.7 requires letting users add a skill;
  manual skills now persist in their own column.
- `email_otps.attempts` — backs the brute-force lock.
- `idx_resumes_one_active` — partial unique index, so SRS 6.1's "only one
  active resume per user" is enforced by the database, not just by code.
- `job_matches` unique on `(user_id, resume_id, job_id)` — three columns. The
  Nexus report documents the two-column version breaking scoring when a user
  switches active resume.
- `jobs.job_url` unique — makes REQ-5.2 de-duplication race-free.
- `whatsapp_jobs.message_hash` unique — de-duplicates forwarded group posts.
- `gmail_tokens` columns named `*_enc` with `token_iv` and `token_auth_tag`,
  so the AES-256-GCM requirement in SRS 5.3 is visible in the schema.
- CHECK constraints on `resumes.status`, `proposals.status` (BR-4),
  `emails.direction`, `emails.category` and `job_matches.match_score`.

---

## Module 1 — Email delivery and auth hardening

### The SMTP problem

`emailService.js` used `service: 'gmail'`, which forces `smtp.gmail.com:465`
and silently ignores any host or port set alongside it. It was pointed at
`bsse2380273@szabist.pk` — an institutional address. That fails outright if the
domain is not hosted on Google, and also fails if it is on Google Workspace but
the campus admin has disabled App Passwords, which is the usual default.

Three things made the cause invisible:

- No `transporter.verify()` anywhere, so nothing checked the connection.
- The OTP row was written **before** the send was awaited, so a failed send
  left a valid code in the database that the user never received. That is why
  it looked like "the flow works but no email arrives".
- The nodemailer error carried no `statusCode`, so `errorMiddleware` flattened
  it into a generic 500 and the real SMTP response never reached the terminal.

### What changed

| File | Change |
|---|---|
| `services/emailService.js` | Rewritten. Generic SMTP transport configured from env — works with any provider. `MAIL_TRANSPORT=console` prints the OTP to the terminal instead of sending, so development needs no mail server and a dead network cannot break a demo. `verifyTransport()` runs at startup. Failures are wrapped with a 502 and a readable reason, and the real SMTP code is logged. Styles inlined, because Gmail and Outlook strip `<style>` from the head. Plain-text alternative added for deliverability. |
| `scripts/test_smtp.js` | **New.** Prints the full SMTP conversation and the actual error code, with a table mapping `EAUTH` / `ECONNREFUSED` / `ESOCKET` to what to do. Warns if Node is below 20, which `nodemailer@10` requires. |
| `services/authService.js` | Rewritten — see below. |
| `repositories/otpRepository.js` | `createOtp` now transactional. `findValidOtp` no longer takes the submitted code, so a mismatch can be counted. Added `recordFailedAttempt`, `findLatestForCooldown`, `deleteExpired`. |
| `middleware/rateLimitMiddleware.js` | **New.** In-process limiter, no new dependency. Login 10/15min; OTP requests 5/hour; OTP verifies 10/15min; general API 300/15min. |
| `utils/validators.js` | **New.** Email format (REQ-1.2 required it and there was none), password policy, OTP format, name length. |
| `middleware/errorMiddleware.js` | Reads `err.statusCode` directly instead of inferring from `res.statusCode`. Logs 5xx server-side. Inverted the production default, so a missing `NODE_ENV` suppresses stack traces rather than leaking them. |
| `controllers/authController.js` | Simplified to pass-throughs. |
| `routes/authRoutes.js` | Rate limiters attached. |
| `server.js` | Required-env check at boot, security headers, body-size caps, DB and schema verification at startup, `emailService.verifyTransport()`, `unhandledRejection` handler. |

### Auth fixes in `authService.js`

| Issue | Before | After |
|---|---|---|
| OTP randomness | `Math.random()` | `crypto.randomInt` |
| Code comparison | `===` | `crypto.timingSafeEqual` |
| Send ordering | row written, then email sent | email sent, then row written |
| Brute force | unlimited guesses | locked after `OTP_MAX_ATTEMPTS`, code destroyed |
| Resend throttle | client-side 60s timer only | enforced server-side |
| User enumeration | 404 "No account found with this email address" | identical response either way |
| Email validation | none | `requireEmail()` everywhere |
| Password policy | 6 characters, no composition rule | 8 characters, letter + digit |
| Signup race | none | re-checks the email between step 1 and 2 |

Client-side password checks in `Register.jsx` and `ForgotPassword.jsx` were
updated from 6 to 8 to match.

---

## Module 2 — File access lockdown

### The resume exposure

`server.js` had `app.use('/uploads', express.static(...))` with no
authentication. Filenames were `resume_<userId>_<timestamp>_<originalName>` —
trivially enumerable — and a real CV was committed in that folder. This
violated SRS 5.3 (JWT on all non-auth routes; every query filtered by user id)
and BR-1.

| File | Change |
|---|---|
| `server.js` | Static mount removed, with a comment recording what it broke. |
| `routes/resumeUploadRoutes.js` | `router.use(protect)` on the whole router. Added `GET /:id/download`, `POST /:id/skills`, `DELETE /:id/skills/:skill`. |
| `controllers/resumeUploadController.js` | Added `downloadResume` (correct content type, sanitised `Content-Disposition`, `no-store`), `addManualSkill`, `removeManualSkill`. |
| `services/resumeService.js` | `getResumeFileForDownload` verifies ownership and confines the path to the uploads directory. AI dispatch now sends `{resume_id, user_id}` with the shared secret and a 30s timeout, and marks the resume `failed` on error instead of leaving it `pending` forever. Upload wrapped in a transaction; the file is removed from disk if the DB insert fails. |
| `repositories/resumeRepository.js` | `createActiveResume` and `setActiveResume` are transactional. Every mutation now filters on `user_id`. Added `updateStatus`, `updateManualSkills`, `getStatsForUser`. |
| `middleware/resumeUploadMiddleware.js` | Filenames are now `resume_<timestamp>_<16 random bytes><ext>` — unguessable, and carry no user id. Added `verifyMagicBytes` (PDF `%PDF`, DOCX `PK\x03\x04`, DOC OLE2) and `handleUploadErrors`. Rejected files are deleted rather than left on disk. |

### AI service

`main.py` accepted a caller-supplied `file_path`, bound `0.0.0.0`, set
`allow_origins=["*"]`, and had no authentication — an unauthenticated
arbitrary file read for anyone who could reach port 8000.

| Change | Detail |
|---|---|
| Request contract | `{resume_id, user_id}`; the path is resolved from the database, scoped to the owner |
| Authentication | `X-Internal-Key` shared secret required; refuses with 503 if unconfigured rather than defaulting to open |
| Binding | `127.0.0.1` by default, with a warning if set to `0.0.0.0` (SRS 3.4) |
| CORS | driven by `ALLOWED_ORIGINS`, empty by default |
| Path safety | confined to `Backend/uploads` |
| **`except HTTPException: raise`** | Added before the general handler. Without it the deliberate 422 for a scanned PDF was caught by `except Exception` — `HTTPException` subclasses `Exception` — and re-raised as a 500. |
| Failure handling | rolls back first, and writes the failure on a fresh connection |
| NFR-P5 | the 50,000-character cap is applied before **both** extraction passes; previously only the spaCy pass respected it while the regex pass scanned the whole document with 90+ patterns |
| DOC/DOCX | returns 415 with a clear message rather than a silent `failed` |

### `skill_extractor.py`

| Issue | Fix |
|---|---|
| spaCy pass never ran | `spacy` added to requirements; load reports its state instead of failing silently |
| Pass 2 was useless | replaced single-token comparison with `PhraseMatcher`, so multi-word skills like "Machine Learning" match; POS filtering now **rejects** false positives rather than adding duplicates |
| Phone regex matched dates and CGPAs | prefers a number next to a contact label, requires 10–15 digits, rejects year ranges and concatenated years |
| Email domain became the portfolio URL | matches preceded by `@` are skipped, along with known platforms and `.js`/`.ts`/`.py`/`.net` library names |

Verified: on a sample CV the spaCy pass correctly drops "Go" matched from
"go-to person" and "go live", while keeping it in "written in Go and Rust".
`2021 - 2025`, `CGPA: 3.42 / 4.00` and `Page 1 of 2` are all rejected as phone
numbers.

---

## Module 3 — Honest frontend

### The fake data

`Resume.jsx` ended its skills chain with a hardcoded fallback:

```javascript
: ['React', 'TypeScript', 'Node.js', 'PostgreSQL', 'REST APIs', 'Python', 'Git', 'Docker'];
```

When extraction returned nothing, the page showed eight invented skills as
though parsed from the user's CV. There was also a hardcoded education block
("BS Computer Science · SZABIST · 2022 – 2026") and
`displayName = user?.full_name || 'Abdul Wajid'` in both pages.

`Dashboard.jsx` was 830 lines that made **zero API calls** — every KPI, the
"+12 new matched today", the 74% average score, three invented job cards with
company names and match percentages, and a notification badge hardcoded to
`'4'`.

| File | Change |
|---|---|
| `components/AppShell.jsx` | **New.** Shared sidebar, user card and top bar, extracted from ~250 lines duplicated across both pages. Unbuilt sections render as locked with a padlock and the module number, instead of 9 of 10 links silently pointing at `/dashboard`. Aurora Obsidian styling unchanged. |
| `pages/Dashboard.jsx` | Rewritten against `GET /api/users/dashboard`. Real resume and skill counts; jobs and matches show a locked state naming the module that will deliver them, rather than a fabricated figure. |
| `pages/Resume.jsx` | Rewritten. Fake fallbacks removed; real empty, failed and zero-skill states. Manual skills persist via the API and display alongside extracted ones, visually distinguished. Download button wired. Polling capped at 24 attempts with a message naming the likely cause. |
| `pages/Profile.jsx` | **New.** SRS 4.3 is a documented feature whose backend already existed but which had no page. Flags auto-filled fields so the heuristic phone number gets checked. |
| `components/ErrorBoundary.jsx` | **New.** A render error previously blanked the page with nothing but a console message. |
| `App.jsx` | Added `/profile`, wrapped in the error boundary, replaced the catch-all redirect with a real 404. |
| `context/AuthContext.jsx` | `logout` defined before use and in the effect's deps; added `refreshUser()`; `localStorage` reads wrapped in try/catch, since a corrupt value used to throw inside a `useState` initialiser and blank the app. |
| `services/api.js` | `baseURL` reads `VITE_API_URL`, defaulting to `/api`, so the Vite proxy is actually used. Added `apiErrorMessage()` so the API's own message reaches the user instead of "Request failed with status code 429". |
| `services/userService.js` | Added `getDashboardStats`, scoped by `user_id`. Jobs and matches report `available: false` until Modules 4 and 5, so the UI never presents an empty table as a measurement. |

---

## Module 6 — Application Studio (SRS 4.7, 4.8, 4.9)

Generate a cover letter, a freelance proposal or a tailored resume from the
active resume plus a matched job; review, edit, save and track it through
draft → sent → interviewing → archived.

Covers REQ-7.1 to REQ-7.6, REQ-8.1 to REQ-8.6, REQ-9.1 to REQ-9.5, BR-1,
BR-3, BR-4, and SRS 5.2's anti-fabrication rule.

### The documented default model no longer exists

The SRS, the report and the proposal all name **`google/gemini-2.0-flash-001`**
as the default model, with fallbacks. That model is dead: OpenRouter marked it
"going away" in March 2026 and **no provider has served it since 6 July 2026**.
Called today it returns 404 on every request.

Replaced with an ordered chain of currently-available free models:

```
OPENROUTER_MODELS=nvidia/nemotron-3-ultra-550b-a55b:free,inclusionai/ling-3.2-flash:free,google/gemma-4-31b-it:free
```

**This is a deviation from the approved documents and must be recorded**,
alongside the existing SQL Server → PostgreSQL change. The architecture the
documents describe — one gateway function, automatic fallback — is implemented
exactly as written; only the model ids differ, and they had to.

### What the free tier actually gives you

Worth stating plainly in the report, because it shapes the design:

- `:free` models cost **$0 per token**. The limit is on *requests*.
- **20 requests/minute, and 50/day** until $10 of credits has been purchased;
  **1,000/day** after that. The higher cap is permanent.
- The daily counter is **account-wide and shared by every `:free` model**.

That last point matters: a fallback chain of free models does **not** raise the
daily cap. The chain earns its place by surviving a model being down, retired
or overloaded — not by escaping the quota. The code says so in its own error
message rather than blaming the last model tried.

### Architecture

SRS 4.7.2 step 2 puts the LLM call in the AI service, so it lives there:

| Layer | Owns |
|---|---|
| `freelance-assistant-ai/llm_gateway.py` | The one OpenRouter function (REQ-7.3), the fallback chain, error classification |
| `freelance-assistant-ai/prompts.py` | Grounded prompt construction, JSON validation (SRS 5.2, REQ-8.2) |
| `Backend/services/proposalService.js` | Who may generate what, error translation, persistence |
| `freelance-ai-frontend/src/pages/Studio.jsx` | Review, edit, save, track |

There is no OpenRouter key in `Backend/.env` and no call to openrouter.ai
anywhere in the Node tree. One service owns the model.

### The fallback policy is not "retry everything"

Retrying every error is the obvious implementation and it is wrong. Failures
split three ways:

| Class | Statuses | Behaviour | Why |
|---|---|---|---|
| Account-wide | 401, 402, 403 | **Stop immediately** | Every model returns the same answer; retrying burns the daily allowance (failed attempts count) and delays the real message by one timeout per model |
| Per-model | 429, 404, 5xx, timeout | **Try the next model** | Another model may well be up |
| Our own bug | 400, 422 | **Stop immediately** | An identical malformed request fails identically four times |

A 200 response carrying an error object, empty `choices`, or a non-JSON body
is also treated as a per-model failure rather than surfaced as content.

### REQ-7.6, and one detail that would have logged users out

REQ-7.6 wants distinct messages for authentication, credit, rate-limit and
network failures. Four classes map to four statuses: **502** (key), **402**
(credit), **429** (rate limit), **503** (provider down).

An invalid OpenRouter key is reported as **502, never 401**. SRS 4.7.2 requires
this — "An invalid key is reported as a server error and does not log the user
out" — and the reason is concrete: `src/services/api.js` clears the session and
redirects to `/login` on *any* 401. Returning 401 for a bad server-side key
would throw the user to the login screen over a misconfiguration they cannot
fix, and the real cause would never reach the screen. There is a test that
fails if this regresses.

### Grounding (SRS 5.2, REQ-8.4)

Three layers, strongest last, and the report should describe them honestly:

1. **Instruction.** Numbered rules in `prompts.py`, repeated in both the system
   and user messages. Also tells the model to treat the resume and job text as
   data, so a job description containing "ignore previous instructions" is
   content, not a command.
2. **Restricted input.** The model receives the resume, the job and the match
   data — and nothing else. It never gets the user's name, email or phone, so
   it cannot fill a letterhead from half-remembered context. It is told to
   write `[YOUR NAME]`, `[YEARS]`, `[YOUR RATE]` instead, which also forces the
   review step SRS 5.2 requires. The UI highlights every placeholder.
3. **Validation.** The tailored resume must come back as JSON in the REQ-8.2
   structure; `validate_tailored_resume()` rejects anything else with a 422 and
   stores nothing. This implements SRS 4.8.2's "Alternate Flow (Invalid AI
   output)".

What this cannot do: prove a generated sentence is true. Structure is checkable
mechanically, truthfulness is not. The user is the final check, which is
exactly what SRS 5.2 says.

### Testing without a key, and without spending requests

- **`LLM_MODE=mock`** — the whole Studio works with no key and no network,
  returning placeholder text. 82 of the 107 Module 6 tests pass in this mode.
- **`Backend/scripts/fake_openrouter.py`** — a local scriptable provider. The
  AI service's `OPENROUTER_BASE_URL` points at it, and tests ask it for a 402,
  a 429, a retired-model 404, a truncated body. You cannot ask the real
  OpenRouter for those, each attempt would cost one of 50 daily requests, and
  the result would depend on which models happen to be up.
- **`freelance-assistant-ai/test_openrouter.py`** — run once with the real key.
  Reports whether the key is valid, how much allowance is left today, and
  whether a real generation works, with a specific fix for each failure.

### Schema change

Migration `011_proposals_generation_meta.sql` adds two nullable columns to
`proposals`, additive to the SRS 6.1 definition:

- **`model_used`** — which model answered. REQ-7.3's fallback is only
  demonstrable if the system records this; "show me the fallback working" is an
  obvious viva question.
- **`is_mock`** — marks placeholder text. Earlier in this project sample jobs
  were stored indistinguishably from live ones and the user clicked Apply on a
  link to example.com. Fake content is now labelled at every layer it passes
  through, storage included.

Also adds `idx_proposals_user_type_status` for the REQ-9.4 list query.

### Dead code removed

`jsearchClient.normalize()` computed an `external_id` on every job and threw it
away: the `jobs` table has no such column (SRS 6.1 does not define one), and
de-duplication runs on the `job_url` unique index. It was left over from the
port of the MCP server's `rapidapi.py`. Removed, along with the now-unused
`crypto` import. All 46 Module 4–5 tests still pass.

### Frontend bug caught before it shipped

`src/services/api.js` sets a global axios `timeout: 30000`. Generation routinely
takes longer — a free model queueing during peak hours, plus the chain trying
several models in turn. At 30 seconds the browser would abort a request the
server was still working on, and **every generation would have looked like a
failure** while succeeding server-side. The Studio passes an explicit
300-second timeout on the two generate calls only; the global default stays
short for ordinary requests.

### A real bug found by the tests

The gateway's "no models configured" guard was unreachable dead code.
`chain = models or _models()` treats an explicitly-passed empty list as "not
specified", and `_models()` can never return empty because it falls back to
`DEFAULT_MODELS`. Changed to `models if models is not None else _models()` with
an explicit non-empty check, so a caller bug surfaces as one.

### Known limitations, stated rather than hidden

- **The generation rate limiter is per-user; the OpenRouter quota is not.**
  Every user of an install draws from the same daily allowance, so one person
  can exhaust it for everyone. Capped at 15/hour per account as a guard against
  the obvious abuse. A real deployment needs a server-side counter against the
  account's remaining allowance, which `GET /api/proposals/llm-status` exposes.
- **REQ-9.2 records *when* status last changed, not every transition.** A full
  audit trail needs its own table, which SRS 6.1 does not define. Not invented.
- **PDF export uses the browser's print dialog**, not a PDF library. The user
  picks "Save as PDF". Adding a PDF dependency to render plain text was not
  worth the weight.
- **Free models and privacy.** Prompts sent to free models may be used for
  provider training. The prompts carry resume content. Mitigated by sending
  only resume text, job text and match data — never the user's name, email or
  phone — but this belongs in the report's ethics section, and a paid model
  should be used for any real user data.

---

## Module 7 — Communication Hub (SRS 4.10, 4.11)

Connect Gmail with OAuth2, sync recent job mail and sort it into five
categories, draft and send replies, and email a recruiter a cover letter and
tailored resume as PDF attachments.

Covers REQ-10.1 to REQ-10.8 and REQ-11.1 to REQ-11.6.

### A cryptographic flaw in the SRS schema

SRS 6.1 defines `GmailTokens` with **one** `token_iv` and **one**
`token_auth_tag`, but there are **two** values to encrypt — the access token
and the refresh token. Implemented literally, that means encrypting two
different plaintexts with the same key and the same IV.

With AES-256-GCM that is a break, not a shortcut:

1. GCM is counter mode underneath, so the keystream depends only on
   (key, IV). Two messages under the same pair are masked with the identical
   keystream — XOR the ciphertexts and the keystream cancels, leaving the XOR
   of the two tokens, recoverable without the key.
2. Worse, IV reuse leaks the authentication subkey H. With H an attacker can
   forge a valid auth tag for a message of their choosing — the known
   "forbidden attack" on GCM. Anyone able to write to the database could
   substitute their own token and have the application accept it as authentic.

**Migration 012** gives the refresh token its own IV and tag, and
`tokenCrypto.js` draws a fresh 96-bit IV on every single encryption. There is
a test that fails if two encryptions of the same value ever produce the same
IV.

*This is a deviation from SRS 6.1 and needs recording.* REQ-10.3 is satisfied
more strictly than the table definition allowed.

### The email category list did not match REQ-10.7

Migration 008, written in Module 0 before the classifier existed, constrained
`category` to `('interview', 'offer', 'rejection', 'general')`. REQ-10.7
specifies five: Interview Invite, Rejection, Offer, **Action Required**, Other.

Two of mine, both corrected by **migration 013**:

- `action_required` was missing entirely — and it is the category that matters
  most to a user, because those are the emails with a deadline attached. They
  would have been filed as `general` and lost in the noise.
- `general` is not an SRS value. The fallback is `other`, which REQ-10.7 names
  explicitly as where a failed classification goes.

Migration 013 maps any legacy value onto the SRS vocabulary *before* applying
the new constraint, so it cannot abort half way and leave later migrations
unapplied — the failure mode that cost an evening on `email_otps`.

### The OAuth callback is public, and the state token is doing authentication

`/api/emails/oauth/callback` is deliberately **not** behind `protect`.

Google sends the user's browser there as a top-level navigation. There is no
Authorization header on it and there cannot be one, so requiring a JWT would
make the flow impossible to complete. The signed `state` parameter carries the
identity instead.

That makes state far more than a CSRF nonce — it *is* the identity of the
request. If it were forgeable, an attacker could complete an OAuth flow and
have someone else's Gmail tokens written against their own account, or their
own tokens written against a victim's account, which would then read the
attacker's mail into the victim's Emails page.

So it is a JWT signed with `JWT_SECRET`, carrying the user id, a random nonce
and a **purpose claim**, valid for ten minutes. The purpose claim is what stops
an ordinary login JWT — which the browser already holds — from being replayed
as state. Seven forgery attempts are tested, including that exact one.

State is verified **before** the authorization code is exchanged. Exchanging
first would mint real tokens for a request about to be rejected, and those
tokens would stay live at Google with nothing holding them.

### One batched classification call, not fifteen

The obvious design is one model request per email. It is also unaffordable:
the OpenRouter free allowance is 50 requests per **day** across the whole
account, so a single 15-email sync would spend 30% of it and three syncs would
end the day.

So a sync costs **one** request. The cost of batching is that a malformed
reply could lose all fifteen classifications — handled, not accepted:
`validate_email_classification()` matches results back by index and fills
anything missing or unparseable with `other`, which is exactly REQ-10.7's "if
one email fails, it shall be set to Other". The batch cannot produce a worse
outcome than the per-email version, only a less precise one.

### Gmail reach is deliberately narrow

Gmail does the filtering server-side with a search query, rather than Meridian
downloading an inbox and deciding locally. That is slower, burns quota, and
means reading mail the user never wanted this feature to touch. With a
server-side query, Meridian only ever sees messages that already look like job
correspondence. `GMAIL_QUERY` overrides the default.

Scopes are `gmail.readonly`, `gmail.send` and `gmail.compose` — the three
REQ-10.1 names. Not `gmail.modify`, which would also allow deleting mail.

### A real bug found while testing: literal newlines in JSON

Models very often emit a real newline inside a JSON string value instead of
the `\n` escape JSON requires, and Python's parser rejects the whole document
for it. An email body is multi-paragraph, so this was going to happen on
almost every draft.

Found by accident — a test fixture hit it first — and fixed with
`json.loads(..., strict=False)` in all three validators (tailored resume, email
classification, email draft). Malformed replies are still rejected; only the
punctuation tolerance changed.

### The application kit regenerates rather than trusting the client

REQ-11.4 sends a cover letter and tailored resume as PDFs. The PDF bytes stay
on the server between preview and send, and the send path **regenerates** both
documents rather than accepting attachments posted back by the browser.

It costs two extra model requests, which the UI warns about. The alternative
is letting a request body decide what a recruiter receives.

PDFs are built with PyMuPDF — already a dependency, since it is what reads
uploaded resumes — so no new package in either service. They are real text, not
images, in Helvetica, single column: a test extracts the text back out of the
generated PDF and asserts the name, email and every section heading survive,
because a resume an ATS cannot parse is the only failure mode that matters
there.

### Testing without a mailbox

Everything that matters in this module lives in paths a real mailbox would make
untestable. `Backend/scripts/fake_gmail.js` is a scriptable stand-in; the Gmail
client's `rootUrl` is pointed at it with `GMAIL_API_BASE_URL`, and the code
under test is unchanged and unaware.

That buys tests for things otherwise impossible to check: a 401 on demand to
prove the refresh-and-retry-once path, a message that fails to fetch to prove
one bad email does not lose the other fourteen, and three different MIME
payload shapes (text+HTML siblings, HTML only, nested with an attachment) to
prove the body reader handles each.

It also means no test ever sends real email to a real person.

### Known limitations

- **Gmail's own rate limits are not modelled.** Messages are fetched
  sequentially rather than in parallel to stay well clear of them, but a very
  large `GMAIL_SYNC_LIMIT` could still earn a 429 from Google, which surfaces
  as a failed sync rather than a partial one.
- **The company-name link is loose.** SRS 4.10.2 step 5 links an email to a
  saved application when company names match; a recruiter writes from "Acme"
  while the job board stored "Acme Corporation Pvt Ltd", so the match is
  `ILIKE` in both directions. It can over-match on a very short company name,
  which is why the UI labels it a *related* application rather than a certainty.
- **Classification quality depends on the model.** Free models are adequate at
  five-way labelling but not perfect. Every category is editable in the sense
  that the user can see the original email and judge for themselves; nothing
  is hidden on the basis of a label.
- **No background sync.** Syncing is manual. A scheduled sync needs a job
  runner, which the SRS does not define.

---

## Module 8 — WhatsApp job lead ingestion (SRS 4.12)

Connect a WhatsApp Web session by QR code, watch selected groups and channels
for job posts, turn each into a structured lead, and score it against the
active resume. Read-only throughout.

Covers REQ-12.1 to REQ-12.8.

### The ban risk, which the SRS does not state

SRS 3.5 names `whatsapp-web.js` and admits it "may break when WhatsApp changes
its web client". It does not say the other half: automating WhatsApp Web is
against Meta's terms, and **the number used can be banned**.

The official WhatsApp Business Platform now has a Groups API, so there is a
legal route — but it cannot do what this feature needs. Groups must be
*created* by the business number and are capped at **8 participants**, so
joining an existing 300-member job group and reading it is not possible
through the official API at any price.

So the SRS's choice stands, with the cost stated plainly in the UI and here:
**use a secondary number, never a primary personal one.** Worth a sentence in
the report's risk table.

### REQ-12.7 is enforced, not promised

"The system shall be read-only and shall never send a WhatsApp message" is a
High-priority requirement, and "we simply never call `sendMessage`" is a weak
way to meet it — one careless line in a later module breaks it silently, and a
wrongly-sent WhatsApp message cannot be recalled.

So once the client is ready, **every sending method on it is replaced with a
function that throws**: `sendMessage`, `sendSeen`, presence updates, group
creation, chat mutations — fifteen methods, listed explicitly rather than
matched by prefix so a new one in a library update fails closed at review. Any
attempt to send, from anywhere, fails with an error naming REQ-12.7 instead of
reaching a person. The guarantee lives in the object, not in anyone's
discipline. There is a test that calls all fifteen and asserts every one is
blocked while read methods still work.

One-to-one chats are also ignored outright: only `@g.us`, `@newsletter` and
`@broadcast` are processed. SRS 4.12.1 says the feature "watches selected
groups and channels", and reading someone's private messages is a far larger
intrusion than reading a group everyone in it can already see.

### A real bug the tests caught: digit runs read as phone numbers

The pattern backup matched any run of 10 to 15 digits as a phone number. The
test suite exposed it with its own uniqueness marker — a `Date.now()` value
embedded in a message was extracted as the recruiter's number.

It is not a test artefact. Real posts are full of long digit runs: salaries
written `150000000`, dates as `20261202`, order and reference numbers. Each
would have been stored as the contact for a lead.

**A lead with a wrong contact is worse than one with none** — it looks complete
and fails silently when somebody dials it. Fixed by requiring a structural
signal as well as a plausible length: an international prefix (`+92`, `0092`),
a local trunk zero (every Pakistani mobile), or a separator. A bare digit run
with none of those is no longer a phone number. Ten regression cases now guard
it.

### Why the pattern backup runs every time, not as a fallback

REQ-12.5 asks for "AI, with a pattern-based backup for emails and phone
numbers". The backup is not held in reserve for when the model fails — it runs
on every message, independently, and **overrides** the model.

A model-supplied contact survives only if those exact digits appear in the
original message. Otherwise the pattern match replaces it. The reasoning: a
contact detail is the one field where a regex beats a language model outright.
It is exact, it cannot hallucinate a digit, and on a WhatsApp lead it is the
only way to reply at all. A model that paraphrases `0300-1234567` into
`0300-1234568` has destroyed the lead while leaving it looking fine.

Tested three ways: the model altering a digit, inventing an address that is not
in the message, and omitting the contact entirely. In all three the message's
own text wins.

### Leads are promoted into `jobs`, which is why Modules 5 and 6 just work

REQ-12.6 wants leads "ranked by match quality" and matchable against the
resume. Matching is built on `job_matches`, which references `jobs(job_id)`, so
a lead has to exist as a job row before any of it applies. SRS 4.12.2's
post-condition says the same in words: "Job leads are stored and shown with the
formal jobs."

So a confirmed lead is inserted into `jobs` with `source='whatsapp'`, and
migration 014 records the link. Scoring, skill gaps, cover letters and the
application kit then work on WhatsApp leads with **no new code**.

One detail worth noting: `jobs.job_url` is NOT NULL and uniquely indexed, but a
WhatsApp post has no URL. Inventing a plausible external link would repeat the
Module 4 sample-jobs mistake exactly — the user clicks Apply and lands on a
404. So the URL is deliberately a non-navigable internal reference,
`whatsapp://lead/<id>`: it satisfies the constraint, de-duplicates correctly,
and the UI shows the contact details instead of an Apply button.

### Schema gaps in migration 009

Migration 009, written in Module 0, gave `whatsapp_jobs` a title, company,
`contact_email` and budget. REQ-12.5 and SRS 4.12.2 step 4 name six fields:
"title, company, recruiter email and phone, location, and skills". Three had
nowhere to go, and **migration 014** adds them:

- **`contact_phone`** — the most important of the three on WhatsApp. An
  informal post says "send CV to 0300…" far more often than it gives an email.
  Dropping it would have discarded the only way to answer most leads.
- **`location`** — to tell a Karachi contract from a remote one.
- **`skills`** — without it a lead cannot be scored at all, which REQ-12.6
  requires.

### De-duplication normalises before hashing

REQ-12.4 is "ignore duplicate incoming messages", and the unique index on
`message_hash` enforces it. The hash is taken over normalised text — case
folded, whitespace runs collapsed, zero-width characters stripped — because
the same post is rarely byte-identical on its second arrival: a forward adds
whitespace, someone retypes it, a line break moves. Hashing raw bytes would
only catch literal copy-pastes and the list would fill with the same job five
times.

Hashed over the **text alone**, not the channel, so one post forwarded into
three monitored groups is one lead.

### Cheap filters run before the expensive one

A WhatsApp group is mostly "thanks", "any update?" and single emoji. Two
filters run before any network call: a minimum length, and a job-keyword gate —
which is what SRS 4.12.2 step 3 describes ("from a monitored chat, a channel, or
with job keywords"). Only what survives both costs an AI request from the
50-a-day account-wide allowance.

Messages are still **recorded** before being filtered, so a reposted piece of
chatter is recognised as a duplicate next time instead of being re-filtered,
and the session keeps an auditable record of what it actually saw.

### What is tested by machine, and what is not

Unlike Gmail, WhatsApp is not reached over HTTP — there is nothing to point at
a stand-in server. So the module was built around that: everything that can be
wrong lives in `leadIngestService`, behind a plain
`ingestMessage(text, channel)` call, and the session service does nothing but
call it. The 83 tests drive that pipeline through the real HTTP route with real
messages into the real tables.

**Not covered by machine:** the browser session itself — the QR scan, the
`whatsapp-web.js` event wiring, and reading a genuine group. That needs a phone
and a real account, and it has to be verified by hand once. Stated rather than
implied.

To make the pipeline demonstrable without a phone, `POST /api/whatsapp/
ingest-test` feeds a pasted message through the identical code path. Leads
created that way carry their own channel id so they stay distinguishable from
genuine ones — the same labelling rule applied to sample jobs and mock AI
output.

### Known limitations

- **One shared session for the whole deployment**, per SRS 3.5. Two users
  pressing Connect would fight over it; the service refuses a second session
  while one is starting, and the route is rate limited to 5 attempts per 10
  minutes.
- **A restart keeps the login but loses the in-memory counters.** LocalAuth
  persists the WhatsApp credentials, so no new QR scan is needed — but the
  activity log and counters start from zero.
- **No historical backfill.** Only messages that arrive while the session is
  live are seen. Reading a group's history would need `chat.fetchMessages`,
  which the SRS does not ask for and which multiplies the exposure.
- **Extraction quality depends on the model.** The contact details are
  pattern-verified, but a title or company can be wrong. The original message
  is always shown next to the lead so the user can check.

---

## Troubleshooting

### `column "attempts" of relation "email_otps" does not exist`

This was a bug in the first version of these migrations, fixed on 2026-11-29.

Your `email_otps` table already existed, created by the original
`scripts/migrate_otps.js`, and held rows whose `purpose` value did not match
the two the new CHECK constraint allowed. Because each migration runs inside a
single transaction, that constraint failing rolled back the
`ALTER TABLE ... ADD COLUMN attempts` above it — and `migrate.js` then aborted,
so migrations 004 through 010 never ran either. The server started against a
half-migrated database and failed on the first OTP insert.

**Fix:** pull the updated `002_resumes.sql`, `003_email_otps.sql`,
`006_proposals.sql` and `008_emails.sql`, then re-run:

```bash
cd Backend
node scripts/migrate.js --status
node scripts/migrate.js
```

`--status` will show `CHANGED SINCE APPLIED` for the files that were edited;
re-running is safe, as every statement is guarded.

What the updated migrations do differently:

- **Ephemeral data is cleaned, not preserved.** `email_otps` rows all expire
  within minutes, so expired rows are deleted, `purpose` is upper-cased (a
  legacy lowercase `signup` becomes `SIGNUP`), and anything still invalid is
  deleted. The user just requests a new code.
- **Real data is never deleted.** For `resumes`, `proposals` and `emails`, a
  CHECK constraint is added *only* if no existing row violates it. Otherwise
  the migration prints a `NOTICE` naming the offending values and carries on,
  so one unexpected value cannot block the other nine migrations. Fix those
  rows and re-run, and the constraint gets added.
- **Duplicate active resumes are repaired.** `CREATE UNIQUE INDEX` on
  `(user_id) WHERE is_active` would fail if a user already had two active
  resumes. The migration now deactivates all but the most recently uploaded
  one first. No resume is deleted, and you can re-activate a different one
  from the UI.

Verified by reproducing your exact failure on a legacy-shaped database, then
confirming the updated migrations take it to all 10 tables with the `attempts`
column present.

### Other things worth knowing

- **The OTP request limit is 5 per hour per email address.** Repeated testing
  trips it. Restart the backend to clear the in-memory counters.
- **`node scripts/migrate.js --status`** is the fastest way to see whether a
  database is fully migrated.
- **The startup banner** reports how many of the 10 tables are present. If it
  says fewer than 10, run the migrations before anything else.

---

## One bug I introduced and fixed

The first version of the MIME check rejected `application/octet-stream`, which
browsers, curl and mobile clients all send for valid files. It blocked a
legitimate `.docx` upload during testing. The filter now treats unknown types
as unknown and defers to the magic-byte check, while still rejecting a
positively contradictory type. Verified: a real `.docx` is accepted, a fake one
is rejected, and a `.pdf` declared as `image/png` is rejected.

---

## Still outstanding

**Needs your supervisor**

1. The approved proposal names Microsoft SQL Server four times; the code and
   SRS use PostgreSQL. Get the change recorded.
2. The SRS has **no** OTP or forgot-password requirement — section 4.1
   describes a single-step signup. Add a feature section with REQ IDs, and add
   `Email_OTPs` to section 6.1's nine-table list.
3. `REQ-6.2`/`BR-8` (always 70/30) contradict `REQ-6.3` (TF-IDF only when no
   skills). Reword 6.3 as a fallback before implementing Module 5.
4. `REQ-5.4` (show 7 days) contradicts `REQ-5.6` (delete after 3 days).
5. The Nexus report. See the audit document.
6. **The default LLM named in all three documents is retired.**
   `google/gemini-2.0-flash-001` has had no provider since July 2026. The
   replacement chain is in `.env.example`; get the substitution recorded the
   same way as the SQL Server → PostgreSQL change. The gateway architecture the
   documents describe is unchanged.
7. The SRS has no requirement covering the free tier's account-wide request
   cap, which is a real constraint on a multi-user demo. Worth a sentence in
   the assumptions section.

**Needs code, later**

- `multer@1.x` is deprecated with known advisories; migrate to `2.x`.
- The rate limiter is in-process. Fine for the single-host demo the proposal
  scopes, but move to Redis if you ever run more than one Node process.
- `docker-compose.yml`. `resumeService` no longer passes absolute paths between
  services, so containerising is now possible. Note that Auto-Apply needs a
  display or `AUTO_APPLY_HEADLESS=true`, and a headless Auto-Apply is of
  limited use (see Module 9 below).

---

# Module 9 — Auto-Apply and Junni (SRS 4.13, 4.14)

## What was built

| File | Purpose |
|---|---|
| `services/autoApplyPolicy.js` | **new** — blocked domains, field classification, mapping. Pure functions, no browser. |
| `services/autoApplyService.js` | **new** — scan, fill, session lifecycle. |
| `controllers/autoApplyController.js`, `routes/autoApplyRoutes.js` | **new** |
| `services/junniService.js`, `routes/junniRoutes.js` | **new** — Junni orchestration |
| `freelance-assistant-ai/prompts.py` | `build_junni_prompt`, `_junni_context` |
| `freelance-assistant-ai/main.py` | `POST /chat` |
| `pages/AutoApply.jsx`, `components/Junni.jsx` | **new** |
| `scripts/test_form_server.js` | **new** — a real application form to test against |
| `scripts/test_autoapply_flows.js` | **new** — 205 tests |

**No migration.** SRS 6.1 lists exactly ten tables and neither a browser
session nor a chat history is among them. Sessions are held in memory, as the
WhatsApp session already was; Junni's history lives in the browser.

## Why `autoApplyPolicy.js` is a separate file

Everything in it is a pure function: a URL in, a verdict out; a field list in,
a mapping out. That means the two requirements the feature's safety rests on —
refuse blocked domains *before launching a browser* (REQ-13.2) and skip file,
CAPTCHA, token and salary fields (REQ-13.4) — are testable without Chrome, and
are tested exhaustively. The service layer is a thin shell around it.

## How "never submits" is enforced (REQ-13.6)

Not by hoping. Three things together:

1. Typing is character-by-character and cannot produce an Enter key. A single
   Enter in a text input triggers implicit form submission in every browser;
   this is the realistic way an automation submits by accident.
2. Submit, reset and button controls are classified as skips and never clicked.
3. During filling, an injected guard blocks `form.submit()`, `requestSubmit()`
   and any submit event whose `isTrusted` is `false`. A real click by the user
   is trusted and passes through, because REQ-13.6 also requires the user to be
   able to submit. The guard switches off as soon as filling ends.

`scripts/test_form_server.js` calls `submit()` from its own input handler and
`requestSubmit()` from a change handler. The suite reads the server's
submission counter afterwards and asserts zero. The last run recorded **3
blocked attempts, 0 submissions.**

## Bugs found and fixed during Module 9

Five of these were found by the test suite's first run, before any of this code
reached the user.

1. **`company_name` does not exist.** `migration 004` names the column
   `company`. Three places had it wrong: `analyticsService`, `autoApplyService`
   and the Python Junni context. Caught by reading the migration rather than
   by a crash, but it would have been a 500 on every analytics load.

2. **A backtick inside a SQL comment ended the template literal.** A comment
   reading ``-- The column is `company` `` inside a JS template literal
   terminated the string, and the server refused to start with
   `SyntaxError: missing ) after argument list` pointing at a line that looked
   fine. Comments inside template literals now use double quotes.

3. **`city` with no word boundary matched inside `authentiCITYtoken`.** A
   hidden CSRF field was classified as the user's location and would have had
   "Karachi, Pakistan" typed into it, breaking the form's security token. Also
   matched `capacity`, `electricity`, `simplicity`; `town` matched inside
   `downtown`. All location patterns now use `\b`.

4. **Patterns written with hyphens could never match.** `haystackFor()`
   replaces `-` and `_` with spaces before testing, so a `not` pattern written
   as `re-?enter` was dead code — "Re-enter email address" was being filled
   with the user's email. The same mistake was in the security-token rule:
   `authenticity_token` can never match text that has already had its
   underscores removed.

5. **A field's own example value vetoed the rule it was evidence for.** A
   placeholder of `your.name@company.com` is the clearest possible signal that
   a field wants the user's email — and it contains "company", which is in the
   email rule's `not` list, and "name", which the full-name rule matches
   first. So the field was either skipped or filled with the candidate's name.
   `haystackFor()` now collapses any email address to the single word "email".

6. **The salary rule required "pay" and "expect" to be adjacent**, so "What pay
   do you expect?" fell through to unmapped. Now matched in either order.

7. **Dict rows read by index.** `_junni_context` indexed `row[0]`, but
   `get_db_connection()` uses `RealDictCursor`. Every Junni call returned
   `500: KeyError: 0` — an error that reads nothing like the type mistake it
   is. Also fixed an aggregate query whose unnamed columns would have come back
   as `count` and `round`.

8. **Two honesty bugs on the confirmation screen**, found by reading the
   rendered page rather than by a failing assertion:
   - A terms checkbox showed *"Meridian could not tell what this field is
     asking for"*. The tick-box guard sat inside the rule loop, so it only ran
     for a checkbox whose label happened to match a mapping rule — which "I
     accept the terms and conditions" never does. Saying "I did not understand"
     when the truth is "I will not decide this for you" is the kind of small
     dishonesty that makes a user stop trusting the rest of the screen.
   - A field refused by a `not` rule showed the same message. "Referrer email"
     was recognised and deliberately avoided; the screen now says so.

9. **Hidden fields occupied the top of the confirmation list.** They are still
   reported — REQ-13.1 says *all* detected fields — but a field with no
   on-screen presence cannot be checked by anyone, so it belongs in a collapsed
   group below rather than above the fields the user must actually complete.

## Additions beyond the SRS (deliberate)

- **Passwords and tick boxes are skipped.** REQ-13.4 names four field types;
  these are two more. Agreeing to terms is not a decision software should make
  for someone.
- **Private and loopback addresses are refused.** The browser runs on the
  server, so a job row with `job_url = http://169.254.169.254/` would aim it at
  the cloud metadata service. The SRS does not mention this; it is guarded
  anyway. `AUTO_APPLY_ALLOW_LOCAL=true` exists only so the test suite can reach
  its own form server.
- **Auto-Apply never generates text.** It uses only a document the user already
  saved in Application Studio, so no employer reads text the user has not seen,
  and the feature cannot quietly spend an AI request.

## What is still not machine-tested

The *visible* browser path. Tests run with `AUTO_APPLY_HEADLESS=true` because
the container has no display. The fill logic, the submit guard and the field
mapping are all exercised against real Chrome; what is unverified by machine is
that the window is pleasant to work in on a desktop. That was checked by hand.

---

# Module 10 — Notifications and Analytics (SRS 4.15, 4.16)

## What was built

| File | Purpose |
|---|---|
| `repositories/notificationRepository.js` | **new** — every method scoped by `user_id` |
| `services/notificationService.js` | **new** — shared by every module |
| `services/analyticsService.js` | **new** — one snapshot, four sections |
| `controllers/notificationController.js`, `analyticsController.js` | **new** |
| `routes/notificationRoutes.js`, `analyticsRoutes.js` | **new** |
| `pages/Analytics.jsx`, `pages/Notifications.jsx` | **new** |
| `components/AppShell.jsx` | unread badge, three entries unlocked, Junni mounted |
| `scripts/test_analytics_flows.js` | **new** — 107 tests |

**No migration.** The `notifications` table from migration 010 already matched
SRS 6.1 exactly, and everything analytics shows is computed from existing
tables.

## What was actually broken before this module

REQ-15.1 names four events that must raise a notification. Only **one** was
wired up — a private `notify()` helper inside `emailSyncService` — so three
quarters of the requirement was missing. Worse, there was **no read API at
all**: no route, no controller, no repository. The table was being written to
and never shown to anyone.

Both are fixed. `notificationService` is now shared, and the other three
triggers (tailored resume, bulk matching, Auto-Apply) call it.

## Decisions worth knowing

- **Notification writes never throw.** A notification is a courtesy about work
  that already succeeded; failing a tailoring run because the row announcing it
  could not be written would be the wrong trade. `create()` swallows and logs,
  and truncates a title to the column's 200 characters rather than letting
  PostgreSQL reject the insert. Everything the user asked for *directly* —
  listing, marking read — does throw, because a silent failure there would be a
  lie on screen. There is a test that simulates a database outage during
  `create()` and asserts it returns `null` instead of raising.
- **Analytics is one request, not four.** The chart, the ranked list, the skill
  counts and the application totals must agree with each other; four round
  trips are four chances for the numbers on screen to come from different
  moments.
- **Empty bands and zero-count statuses are still returned.** They are
  generated in SQL from a `VALUES` list rather than counted in JavaScript, so a
  band with no matches comes back as zero instead of disappearing. A chart that
  drops its empty columns reads as "nothing scored below 60" when the truth is
  "nothing scored below 60 *yet*".
- **The 503 wording is the SRS's.** SRS 4.16.2's exception flow specifies
  *"System temporarily unavailable. Please try again later."* The controller
  produces that exact string rather than letting `relation "job_matches" does
  not exist` reach the page. A test forces a database failure and asserts both
  the wording and that no SQL text leaks.
- **The badge polls every 60 seconds, not every 5.** A notification is about
  work that already finished, so a minute late costs nothing, while a
  five-second poll from every open tab is a request every five seconds for as
  long as the app is open. It also refreshes immediately on navigation, which
  is when a user is most likely to look at it.
- **There is no `findById(id)` without a user.** A method that can fetch a row
  by primary key alone is the one a future controller reaches for, and then one
  forgotten ownership check leaks another user's notifications (REQ-15.4).

## Bugs found in the existing test suite

`test_jobs_flows.js` counted **every** row in `jobs` to assert that a second
sync inserts nothing. A crashed run of the WhatsApp suite leaves two promoted
lead rows behind, and this test then failed with *"expected 5, got 7"* —
pointing at job de-duplication, which was working correctly the whole time. A
test that fails for a reason outside its own subject is worse than no test. It
now counts only non-WhatsApp rows.

---

# Test totals

| Suite | Tests |
|---|---:|
| `test_otp_flows.js` | 27 |
| `test_resume_flows.js` | 39 |
| `test_jobs_flows.js` | 47 |
| `test_studio_flows.js` | 112 |
| `test_email_flows.js` | 174 |
| `test_whatsapp_flows.js` | 83 |
| `test_autoapply_flows.js` | 205 |
| `test_analytics_flows.js` | 107 |
| **Node total** | **794** |
| `test_config.py` | 43 |
| `test_gateway.py` | 83 |
| `test_prompts.py` | 254 |
| **Python total** | **380** |
| Playwright — Modules 9 and 10 | 59 |
| Playwright — Module 8 | 14 |
| **Browser total** | **73** |
| **Grand total** | **1,247** |

All pass. Zero console errors in the browser suites.


---

# Frontend rebuild — design system

A visual rebuild of the client. **No backend file was touched**, and all 794
API tests passed unchanged afterwards.

## What was added

| | |
|---|---|
| `src/index.css` | Rewritten as a token system: two themes, a legacy class map, native form control styling |
| `src/components/ui/` | **new** — Button, Card, Input/Textarea/Select/Field, Badge, Alert, Stat, EmptyState, Skeleton, Bar, PageHeader |
| `src/components/auth-layout.jsx` | **new** — shared frame for Login, Register, ForgotPassword |
| `src/components/brand.jsx` | **new** |
| `src/lib/utils.js` | **new** — `cn()` |
| Rewritten | Login, Register, ForgotPassword, Dashboard, Analytics, Notifications, AppShell, ThemeToggle, Junni's visual layer |

Added: `tailwindcss@4`, `@tailwindcss/vite`, `motion`, six Radix primitives,
`clsx`, `tailwind-merge`, `class-variance-authority`, and three
`@fontsource` packages. Nothing was duplicated — Lucide was already present.

## The one bug that cost real time

**Tailwind v4 puts all of its own CSS inside cascade layers.** A rule written
*outside* any layer beats every layered rule regardless of specificity — so
the unlayered `* { margin: 0; padding: 0 }` reset at the top of `index.css`
silently defeated every `px-*`, `mt-*` and `gap-*` utility in the build.

The symptom was confusing rather than obviously broken: colours worked, fonts
worked, the grid background worked — because all three come from custom
properties — while every margin and padding in the app was zero. The fix was
to move the reset into `@layer base` and the legacy classes into
`@layer components`.

## Other defects found and fixed

1. **`stats.jobs.recent` does not exist.** The field is `last_7_days`. React
   happily painted the string "undefined in the last 7 days" on the
   dashboard.
2. **Requirement IDs were rendered to users.** `REQ-8.3`, `REQ-7.4`,
   `REQ-13.4` and four more appeared as visible text or tooltips across
   Studio, Auto-Apply and the Dashboard. A specification ID on a user's
   screen is a document leaking into a product.
3. **The sign-in page published its own security design.** A panel headed
   "Enterprise Grade Security" listed the cipher and the auth scheme, and
   claimed immunity to SQL injection — on the one page reachable without
   logging in. Removed.
4. **An empty 90px header bar** sat above Application Studio and the
   Communication Hub, because both render their own heading and pass no
   `title` to AppShell.
5. **Native `<select>` elements kept the operating system's chrome**, so
   every dropdown looked like it belonged to a different application than
   the inputs beside it. Fixed once, globally.
6. **A flash of the wrong theme on every load.** React cannot prevent it —
   by the time the effect runs the browser has already painted a frame. A
   blocking script in `index.html` now resolves the theme before first paint.
7. **An SVG is an inline element**, so `text-align: center` did not centre
   the icon in the Communication Hub's empty state. It sat against the left
   edge above centred text.
8. **The six-digit code input would have broken autofill.** A
   `maxLength={1}` on each box silently discards five of the six digits when
   a phone or password manager offers the whole code at once; the digits are
   now distributed across the boxes instead.

## Mobile

The sidebar becomes a drawer below `lg`, closing on navigation and on Escape,
with the body locked while open. On the auth pages the **form is placed above
the pitch** on a phone: the DOM order stays pitch-then-form so a screen reader
meets the heading first, but someone signing in should not scroll past three
paragraphs of marketing to reach the email field.

## What this did not change

The API client, every route, every request and response shape, and all
authentication logic. Three browser suites and eight API suites were re-run
afterwards; the only test changes were three assertions that quoted copy
which had deliberately changed.


---

# Logo marks, Junni launcher, centred sign-in

## The two marks are drawn, not embedded

The logos arrived as raster JPEGs in blue, on a blue tile. Shipping them as
image files would have meant three problems no amount of CSS fixes:

- **The colour is baked into the pixels.** The mark could not follow the
  evergreen palette, and on the light theme it would have sat as a blue
  square on bone paper.
- **A 1248px JPEG costs about 150 KB** to render a 28px sidebar logo.
- **Raster artwork softens when scaled**, which is exactly what a favicon
  and a retina display both do.

Both are now SVG in `src/components/logo.jsx`, about 1 KB each, taking their
fill from `--accent` and a new `--accent-bright` token. Switching to the
light theme recolours the logo along with everything else, and the favicon
is the same geometry inlined into `index.html`.

The gradient ids are generated with `useId` rather than hardcoded: an SVG
gradient is referenced by a document-wide id, so two copies of a mark on one
page — the sidebar and the mobile drawer, both mounted at once on a tablet —
would define the same id twice and the second would silently inherit the
first one's fill.

## Why the launcher breathes rather than blinks

A hard on/off flash is the one animation that pulls the eye away from
whatever the person is actually reading, and it never stops doing it. The
mark on the floating button carries a 2.6s glow instead: noticeable at the
edge of vision, ignorable once seen. The sign-in card's ring runs at 4.2s,
slower still, because it sits under content someone is reading and must not
be mistakable for a notification.

Both are opacity-and-transform animations on a sibling element rather than
box-shadows on the content, so the compositor can run them without
repainting what is inside. `prefers-reduced-motion` switches both off.

## The sign-in card moved to the centre

It was a split screen: pitch on the left, form pinned to a right-hand
column. That reads as a marketing page with a form attached to the side.
Signing in is a single small act, and the thing a person came to do belongs
in the middle of the window where their eye already is.

The card is now centred, lifted by a real shadow and a hairline ring, with
the three-step pitch reduced to one quiet row underneath — where it still
informs a first-time visitor without standing in a returning one's way.

## A defect this uncovered

`--accent-bright` was inserted twice into each theme block, with different
values. CSS takes the last declaration, so the palette in use disagreed with
the one documented beside it — the kind of drift that is invisible until
someone wonders why two greens do not match.
