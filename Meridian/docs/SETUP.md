# Meridian — Autonomous Career Suite & AI Freelance Assistant

Final Year Project, BS Computer Science
Shaheed Zulfiqar Ali Bhutto Institute of Science and Technology (SZABIST), Karachi

| | |
|---|---|
| **Team** | Abdul Wajid (2380273), Junaid Bin Waqar (2380233) |
| **Supervisor** | Dr. Muhammad Danish Khan |
| **Architecture** | Polyglot service-oriented; Router → Controller → Service → Repository |
| **Database** | PostgreSQL (`meridian_db`) |

This file is the setup guide required by SRS section 2.6.

---

## Services

| Service | Folder | Port | Stack |
|---|---|---|---|
| Frontend | `freelance-ai-frontend/` | 5173 | React 19, Vite |
| Backend API | `Backend/` | 5000 | Node.js, Express 5 |
| AI / NLP | `freelance-assistant-ai/` | 8000 | Python, FastAPI, PyMuPDF, spaCy |
| Automation | *(not built — FYP-II)* | 8001 | Python, FastAPI, Playwright |

The AI and Automation services bind to `127.0.0.1` and are **not** reachable
from outside the host, per SRS 3.4.

---

## Prerequisites

- **Node.js 20 or newer.** `nodemailer@10` requires it; on Node 18 the backend
  will not start. Check with `node -v`.
- **Python 3.10 or newer**
- **PostgreSQL 13 or newer** (the `is_active` partial unique index needs 9.5+)

---

## First-time setup

### 1. Database

```bash
createdb meridian_db
```

### 2. Backend

```bash
cd Backend
npm install
cp .env.example .env
```

Edit `.env` and set at minimum `DB_PASSWORD`, `JWT_SECRET` and
`INTERNAL_API_KEY`. Generate the two secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Then create the schema:

```bash
node scripts/migrate.js
```

This applies every file in `Backend/migrations/` in order and records what it
applied in a `schema_migrations` table. It is safe to re-run — every statement
uses `IF NOT EXISTS`. Check state at any time with:

```bash
node scripts/migrate.js --status
```

### 3. AI / NLP service

```bash
cd freelance-assistant-ai
python -m venv venv
source venv/bin/activate          # Windows: venv\Scripts\activate
pip install -r requirements.txt
python -m spacy download en_core_web_md
cp .env.example .env
```

Set `DB_PASSWORD` and the **same** `INTERNAL_API_KEY` you put in
`Backend/.env`. The two values must match or every resume upload will fail
with a 401.

The spaCy model download is a separate step because the model is not a pip
package. Skipping it degrades skill extraction to regex-only.

### 4. Frontend

```bash
cd freelance-ai-frontend
npm install
cp .env.example .env
```

---

## Running

Three terminals:

```bash
# Terminal 1 — backend
cd Backend && npm run dev

# Terminal 2 — AI service
cd freelance-assistant-ai && source venv/bin/activate && python main.py

# Terminal 3 — frontend
cd freelance-ai-frontend && npm run dev
```

Open http://localhost:5173

Health checks:

```bash
curl http://localhost:5000/api/health
curl http://127.0.0.1:8000/health
```

---

## Troubleshooting migrations

If the backend reports a missing column, or `migrate.js` stops with `FAILED`,
the database is half-migrated. Each migration runs in one transaction, so a
failure rolls back everything in that file and the runner stops — later
migrations never run.

```bash
node scripts/migrate.js --status   # see what is applied vs pending
node scripts/migrate.js            # apply the rest
```

Every statement is guarded with `IF NOT EXISTS` or an existence check, so
re-running is always safe. CHECK constraints are added only when existing rows
satisfy them; if a row does not, the migration prints a `NOTICE` naming the
offending value and continues rather than blocking the run.

See `CHANGELOG_FIXES.md` for the detailed case of
`column "attempts" of relation "email_otps" does not exist`.

## Email / OTP

Signup and password reset both send a 6-digit code by email.

**For development, leave `MAIL_TRANSPORT=console` in `Backend/.env`.** No mail
is sent; the OTP is printed to the backend terminal in a box like this:

```
┌─────────────────────────────────────────────┐
│  MAIL_TRANSPORT=console — email NOT sent    │
│  To:      student@example.com               │
│  Purpose: SIGNUP                            │
│  OTP:     418207                            │
└─────────────────────────────────────────────┘
```

This means a dead network can never break a demo.

**For real delivery**, set `MAIL_TRANSPORT=smtp` and fill in the `SMTP_*`
variables. Any provider works — the code uses a generic SMTP transport, not a
hardcoded Gmail service. Verify your settings before trusting them:

```bash
cd Backend && node scripts/test_smtp.js
```

That script prints the actual SMTP error code if authentication fails, which
the application-level error handler would otherwise hide behind a generic 500.

> A university Google Workspace address is a poor choice of sender: campus
> admins usually disable App Passwords, and you cannot fix that yourself. Use a
> transactional provider (Brevo, Resend, Mailtrap — all have free tiers) or a
> personal Gmail with 2FA and a fresh App Password.

---

## Environment variables

### `Backend/.env`

| Variable | Purpose |
|---|---|
| `PORT` | API port (default 5000) |
| `NODE_ENV` | `development` or `production`. Stack traces are suppressed in production (SRS 5.3) |
| `DB_HOST` `DB_PORT` `DB_USER` `DB_PASSWORD` `DB_NAME` | PostgreSQL connection |
| `JWT_SECRET` | Token signing key — long and random |
| `JWT_EXPIRES_IN` | Token lifetime (default `7d`) |
| `FRONTEND_URL` | Allowed CORS origin |
| `AI_SERVICE_URL` | AI microservice base URL |
| `INTERNAL_API_KEY` | Shared secret sent to the AI service as `X-Internal-Key` |
| `MAIL_TRANSPORT` | `smtp` or `console` |
| `MAIL_FROM_NAME` `MAIL_FROM_ADDRESS` | Sender identity |
| `SMTP_HOST` `SMTP_PORT` `SMTP_USER` `SMTP_PASS` | SMTP credentials |
| `OTP_TTL_MINUTES` | Code lifetime (default 10) |
| `OTP_MAX_ATTEMPTS` | Failed verifications before lockout (default 5) |
| `OTP_RESEND_COOLDOWN_SECONDS` | Server-side resend throttle (default 60) |

### `freelance-assistant-ai/.env`

| Variable | Purpose |
|---|---|
| `HOST` `PORT` | Bind address — keep `127.0.0.1` |
| `DB_*` | Same database as the backend |
| `INTERNAL_API_KEY` | Must match the backend's |
| `ALLOWED_ORIGINS` | CORS origins; normally empty |
| `MAX_RESUME_CHARS` | Text cap for extraction (NFR-P5, default 50000) |
| `OPENROUTER_API_KEY` | Key for the LLM gateway. **Leave blank to run in mock mode.** |
| `OPENROUTER_MODELS` | Ordered fallback chain, comma-separated (REQ-7.3) |
| `LLM_MODE` | `live` or `mock`. Blank = live if a key is set, else mock |
| `LLM_TIMEOUT_SECONDS` | Per-model timeout (default 90) |
| `OPENROUTER_BASE_URL` | Testing only — point at the fake provider. Blank in normal use |

### `freelance-ai-frontend/.env`

| Variable | Purpose |
|---|---|
| `VITE_API_URL` | API base path. `/api` uses the Vite dev proxy |

---

## Project layout

```
Backend/
  config/        db.js — pg connection pool (max 10, per NFR-P6)
  routes/        thin HTTP routing only
  controllers/   request/response handling
  services/      business logic
  repositories/  parameterised SQL only (SRS 5.3)
  middleware/    auth, error handling, upload validation, rate limiting
  migrations/    numbered .sql files — the source of truth for the schema
  scripts/       migrate.js, test_smtp.js, test_otp_flows.js
  uploads/       user resumes (gitignored — contains personal data)

freelance-assistant-ai/
  main.py              FastAPI app and routes
  db.py                PostgreSQL connection
  extractor.py         PyMuPDF text extraction
  skill_extractor.py   skill dictionary + spaCy pipeline

freelance-ai-frontend/src/
  pages/         Login, Register, ForgotPassword, Dashboard, Resume
  components/    ProtectedRoute, ThemeToggle
  context/       AuthContext, ThemeContext
  services/      api.js — axios client with JWT injection
```

---

## Build status

| Module | Status | Test gate |
|---|---|---|
| 0 — Repo hygiene, migrations, setup guide | Done | `npm run doctor` |
| 1 — Email delivery and auth hardening | Done | `npm run test:auth` — 27 pass |
| 2 — File access lockdown | Done | `npm run test:resume` — 39 pass |
| 3 — Honest frontend data | Done | `npm run test:resume` |
| 4 — Job Discovery (REQ-5.x) | **Done** | `npm run test:jobs` — 46 pass |
| 5 — Hybrid Matching (REQ-6.x) | **Done** | `npm run test:jobs` |
| 6 — Application Studio (REQ-7.x–9.x) | **Done** | `npm run test:studio` — 107 pass |
| 7–10 — FYP-II scope | Not started | — |

243 tests pass across the five suites. Run everything with `npm test` (needs
the AI service running too).

The Communication Hub, WhatsApp, Auto-Apply and Analytics pages do not exist
yet. Their sidebar entries are deliberately marked as locked rather than
linking to a placeholder, so the UI does not imply features that are not there.

### Application Studio

Open **Application Studio**, pick a matched job, and generate a cover letter,
a freelance proposal, or a tailored resume. Nothing is stored until you click
**Save** (REQ-7.4); saved items then move through draft → sent → interviewing
→ archived.

**It works without an API key.** Leave `OPENROUTER_API_KEY` blank and the
service runs in mock mode, returning clearly-labelled placeholder text so the
whole flow can be developed and demonstrated. Mock output is badged in the UI
and flagged in the database — it can never be mistaken for real output.

To use real models:

1. Get a key at **openrouter.ai → Settings → Keys → Create Key**. It starts
   `sk-or-v1-` and is shown only once. Set a credit limit on the key while
   creating it.
2. Paste it into `freelance-assistant-ai/.env` as `OPENROUTER_API_KEY`.
3. Verify it before relying on it:
   ```bash
   cd freelance-assistant-ai
   python test_openrouter.py
   ```
   That reports whether the key is valid, how much of today's allowance is
   left, and whether a real generation works — with a specific fix for each
   kind of failure.

**About the free tier.** Models whose id ends in `:free` cost nothing per
token; the limit is on requests — 20/minute and 50/day, rising permanently to
1,000/day once $10 of credits has ever been purchased. That daily counter is
**account-wide and shared by every `:free` model**, so adding more free models
to the chain does not raise the cap. The fallback chain exists to survive a
model being down, retired or overloaded — not to escape the quota.

The Studio header shows the remaining allowance, because discovering mid-demo
that the day's 50 requests are gone is avoidable.

### Job discovery and matching

Open **Jobs & Matches**, then:

1. **Fetch jobs** — searches using the skills from your active resume and
   stores the results, skipping any job URL already saved (REQ-5.2).
2. **Match my resume** — scores every stored job as
   `0.70 x skill overlap + 0.30 x TF-IDF cosine similarity` (REQ-6.2) and
   lists the skills you are missing (REQ-6.4).

Click any job to see the arithmetic behind its score, the skills you have,
the skills you lack, and a link to apply on the employer's own site.

`JSEARCH_MODE=mock` in `Backend/.env` serves built-in sample jobs instead of
calling RapidAPI. The free JSearch tier is only a few hundred calls a month,
so leave it on mock during development — and it means a dead network cannot
break a demo. Mock results are labelled in the UI; they are never presented
as live listings.

---

## Known deviations from the proposal

1. **Database.** The approved proposal (29-Sep-2026) names Microsoft SQL
   Server; the SRS and the implementation both use PostgreSQL. Both the Node
   backend and the Python AI service share one database, and `pg` plus
   `psycopg2` give the same parameterised-query pattern across both languages
   without an ODBC driver layer on the Python side. **This needs to be
   recorded formally with the supervisor.**
2. **The default LLM named in the SRS, report and proposal is retired.**
   All three documents specify `google/gemini-2.0-flash-001` as the default
   with fallbacks. No provider has served that model on OpenRouter since
   6 July 2026, so it returns 404 on every call. The gateway architecture the
   documents describe — one function, automatic fallback — is implemented
   exactly as written; only the model ids were replaced, with a chain of
   currently-available free models in `.env.example`. **This substitution
   needs recording with the supervisor.**
3. **Email OTP verification** for signup and password reset is implemented but
   appears nowhere in the SRS, which describes a single-step signup in section
   4.1. The SRS needs a feature section and `REQ` IDs for it, and
   `Email_OTPs` needs adding to section 6.1's table list.
