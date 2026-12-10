<div align="center">

<img src="docs/screenshots/sign-in.png" alt="Meridian" width="860">

# Meridian

**An autonomous career workspace for freelancers and job seekers.**

Upload your resume once. Meridian finds the roles that actually fit it, drafts
the application in your own words, sends it from your own inbox, and keeps
track of who replied.

[![License: MIT](https://img.shields.io/badge/License-MIT-0f6b52.svg?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/Node-20+-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Python](https://img.shields.io/badge/Python-3.11+-3776AB?style=flat-square&logo=python&logoColor=white)](https://python.org)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](https://react.dev)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://postgresql.org)
[![Tests](https://img.shields.io/badge/tests-1%2C274%20passing-0f6b52?style=flat-square)](#testing)

<!-- Replace with your deployed URL once AWS and DNS are live. -->
<!-- **[Live demo →](https://meridian.example.com)** -->

</div>

---

## The problem

A serious job search means sending the same application thirty times with
small changes each time. People give up on the tailoring long before they give
up on the search, and send a generic letter to a role that wanted something
specific.

Meridian keeps one copy of your experience and does the repetitive part around
it. Three things, in order:

| | | |
|---|---|---|
| **01** | **Match** | Your resume is scored against live listings — skill overlap first, wording second — and told what each role asks for that you have not listed. |
| **02** | **Write** | A cover letter, proposal or tailored resume drafted strictly from your own experience. The generator is not allowed to invent an employer, a date or a skill. |
| **03** | **Send** | The application goes out from your own Gmail, with replies classified and tracked back to the job. |

---

## Screenshots

<table>
<tr>
<td width="50%"><img src="docs/screenshots/dashboard.png" alt="Dashboard"><br><em>Dashboard — every figure is fetched, none invented</em></td>
<td width="50%"><img src="docs/screenshots/jobs-matches.png" alt="Jobs and matches"><br><em>Jobs &amp; Matches — scores, filters, skill gaps</em></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/analytics.png" alt="Analytics"><br><em>Analytics — score distribution, ranked opportunities, skill gaps</em></td>
<td width="50%"><img src="docs/screenshots/auto-apply.png" alt="Auto-Apply"><br><em>Auto-Apply — every value shown and editable before anything is typed</em></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/junni.png" alt="Junni assistant"><br><em>Junni — answers only from your own stored data</em></td>
<td width="50%"><img src="docs/screenshots/dashboard-light.png" alt="Light theme"><br><em>Light theme — bone paper, not grey-on-white</em></td>
</tr>
</table>

---

## Architecture

A polyglot service-oriented design: each language does what it is best at, and
the two backend services share one PostgreSQL database.

```mermaid
flowchart LR
    subgraph Client
        UI["React 19 + Vite<br/>:5173"]
    end

    subgraph Server["Private network"]
        API["Node.js + Express 5<br/>:5000<br/><br/>auth · orchestration<br/>persistence · access control"]
        AI["Python + FastAPI<br/>:8000<br/><br/>NLP · matching<br/>LLM gateway"]
    end

    DB[("PostgreSQL 16<br/>10 tables")]
    GM["Gmail API<br/>OAuth2 · read/send"]
    JS["RapidAPI JSearch"]
    OR["OpenRouter<br/>multi-model fallback"]
    SMTP["SMTP"]

    UI -->|"JWT · REST"| API
    API -->|"X-Internal-Key"| AI
    API --> DB
    AI --> DB
    API --> JS
    API --> SMTP
    API --> GM
    AI --> OR
```

**Why two backend services.** The NLP work — PyMuPDF text extraction, spaCy
phrase matching, scikit-learn TF-IDF — has no good equivalent in the Node
ecosystem, and the API layer is far more natural in Express. Rather than
compromise on either, each runs where it belongs.

The AI service binds to `127.0.0.1` and requires a shared secret on every
request, so it is never reachable from the public internet.

<details>
<summary><b>Request flow: generating a cover letter</b></summary>

```
Browser            Node API                  Python AI              OpenRouter
   │                   │                         │                      │
   ├─ POST /proposals ─▶                         │                      │
   │   (JWT)           ├─ verify token           │                      │
   │                   ├─ load resume + job      │                      │
   │                   ├─ POST /generate ───────▶                       │
   │                   │   (X-Internal-Key)      ├─ build grounded      │
   │                   │                         │   prompt             │
   │                   │                         ├─ try model 1 ───────▶
   │                   │                         │   429? model 2 ─────▶
   │                   │                         ◀─ text ───────────────┤
   │                   ◀─ { text, model_used } ──┤                      │
   │                   ├─ store draft            │                      │
   ◀─ 201 ─────────────┤                         │                      │
```

Nothing reaches the model that the user did not provide: the prompt carries
their resume text and the job description, and the rules forbid inventing an
employer, a date or a skill that is not in either.

</details>

---

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | React 19, Vite 6, Tailwind CSS v4, Radix UI, Framer Motion | A design system of its own rather than a template (see [Design system](#design-system--ink-bone--evergreen)) |
| API | Node.js 20, Express 5 | Router → Controller → Service → Repository, no ORM |
| AI service | Python 3.11, FastAPI, PyMuPDF, spaCy, scikit-learn | Where the NLP libraries actually live |
| Database | PostgreSQL 16 | Shared by both services; 14 versioned migrations |
| LLM | OpenRouter, multi-model fallback chain | One provider outage does not stop the product |
| Automation | Puppeteer, whatsapp-web.js | Form filling and lead ingestion |
| Auth | JWT, bcrypt, email OTP | OAuth2 for Gmail only |

---

## Features

<details>
<summary><b>Accounts and resumes</b></summary>

- Email OTP on signup and password reset, rate-limited with a resend cooldown
- PDF parsing with PyMuPDF; skills extracted with a spaCy phrase matcher over
  a curated vocabulary, with manual additions kept separate from extracted ones
- A scanned image of a CV has no text to extract, and is reported as such
  rather than silently producing an empty resume

</details>

<details>
<summary><b>Job discovery and hybrid matching</b></summary>

- Live listings from RapidAPI JSearch, de-duplicated by URL
- Each job scored at **70% skill overlap + 30% TF-IDF cosine similarity**, so
  a job that uses different words for the same skills still surfaces
- Every score is explainable: the matched skills, the missing skills, and both
  component scores are stored and shown
- The skills you are missing are aggregated across all matches, so the single
  most useful thing to learn next is a number, not a guess

</details>

<details>
<summary><b>Application Studio</b></summary>

- Cover letters, freelance proposals and tailored resumes
- **Grounded generation**: the prompt carries only the user's own resume and
  the job description, and the rules name the specific inventions that matter
  — employers, dates, figures, skills
- Tailored resumes are ATS-safe: a contact block at the top, no decorative
  headings, no keyword list leaking into the export, and the candidate's real
  name as the first line
- The original resume is never modified; a tailored version is a separate
  document
- Lifecycle tracking: draft → sent → interviewing → archived

</details>

<details>
<summary><b>Communication Hub</b></summary>

- Gmail connected over OAuth2; refresh tokens encrypted with AES-256-GCM
- Only mail matching a job-search query is read, not the whole inbox
- Replies classified into five categories in one batched request per sync,
  not one request per email
- An application kit assembles the CV and cover letter as PDFs server-side and
  sends them as a real multipart message, threaded correctly

</details>

<details>
<summary><b>WhatsApp job leads</b></summary>

- Reads group and channel messages; one-to-one chats are ignored entirely
- **Read-only is enforced, not promised**: all fifteen of the library's sending
  methods are replaced with throwing functions at session start, and the test
  suite calls every one of them to confirm
- De-duplication hashes the normalised message, so the same post forwarded into
  three groups is one lead
- A regex backup extracts phone numbers and email addresses when the AI is
  unavailable, so a spent quota still yields a contactable lead

</details>

<details>
<summary><b>Auto-Apply — fills forms, never submits</b></summary>

Opens a job's application form in a real browser, reads every field with its
label, maps the user's own data onto it, and then stops. The user checks the
form and submits it themselves.

**"Never submits" is enforced three ways, not hoped for:**

1. Typing is character-by-character and can never produce an Enter key — a
   single Enter in a text input triggers implicit form submission in every
   browser, and that is the realistic way an automation submits by accident.
2. Submit, reset and button controls are classified as skips and never clicked.
3. During filling, an injected guard blocks `form.submit()`, `requestSubmit()`
   and any submit event whose `isTrusted` is `false`. A real click by the user
   is trusted and passes straight through.

The test form calls `submit()` from its own input handler, twice. The suite
reads the server's submission counter afterwards and asserts it is zero.

Also: blocked domains are refused **before a browser starts** — the test
asserts the refusal returns in under two seconds, which is proof no Chrome was
launched. Private and loopback addresses are refused too, because the browser
runs server-side and a crafted job URL would otherwise be an SSRF.

</details>

<details>
<summary><b>Junni — the assistant that refuses to guess</b></summary>

A chat widget on every page, answering from the user's own profile, resume
excerpt, matches and applications.

The hard part is that a conversational model will answer a question it cannot
answer rather than admit the gap — ask it "how many years of Python do I have?"
with no such figure in context and it produces a plausible number. Three things
guard against that:

- Empty sections are stated as **EMPTY**, not omitted. An absent section reads
  to a model as "not mentioned"; the words "No resume has been uploaded" read
  as a fact it can report back.
- The rules name the specific inventions that matter rather than a general
  "do not make things up", which models comply with loosely.
- The user's message sits inside a delimited block declared to be data.

Chat history lives in the browser and is never written to the database.

</details>

<details>
<summary><b>Analytics and notifications</b></summary>

- Score distribution in fixed 20-point bands, generated in SQL from a `VALUES`
  list so a band with no matches still comes back as zero — a chart that drops
  its empty columns reads as "nothing scored below 60" when the truth is
  "nothing scored below 60 *yet*"
- One request, not four, so the chart and the list beneath it can never show
  numbers from different moments
- Notification writes never throw: a notification is a courtesy about work that
  already succeeded, and failing a tailoring run because the row announcing it
  could not be written would be the wrong trade

</details>

<details>
<summary><b>LLM gateway with multi-model fallback</b></summary>

One function owns every model call. The fallback policy distinguishes failures
worth retrying from failures that will repeat:

| Response | Action |
|---|---|
| `401` · `402` · `403` | Stop — the account is the problem, not the model |
| `400` · `422` | Stop — our request is malformed |
| `429` · `404` · `5xx` · timeout | Try the next model in the chain |

Reasoning models consume their token budget on thinking before producing an
answer, so the gateway sends an explicit reasoning-effort hint and distinguishes
three separate causes of an empty response.

</details>

---

## Quick start

### Prerequisites

- Node.js 20+
- Python 3.11+
- PostgreSQL 16+
- Chrome or Chromium (for Auto-Apply and WhatsApp)

### 1. Database

```bash
createdb meridian_db_fvp
```

### 2. Backend

```bash
cd Backend
npm install
cp .env.example .env          # fill in DB_* and JWT_SECRET
npm run migrate
npm run dev                   # http://localhost:5000
```

Generate a real `JWT_SECRET` rather than inventing one:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

### 3. AI service

```bash
cd freelance-assistant-ai
python -m venv venv && source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -r requirements.txt
python -m spacy download en_core_web_sm
cp .env.example .env          # the DB_* values and INTERNAL_API_KEY must match Backend/.env
python main.py                # http://localhost:8000
```

### 4. Frontend

```bash
cd freelance-ai-frontend
npm install
npm run dev                   # http://localhost:5173
```

Three terminals, all three running. `npm run doctor` in `Backend/` checks the
configuration and tells you what is missing.

---

## Configuration

Both `.env` files are documented inline in their `.env.example`. The values
that matter most:

| Variable | Where | Notes |
|---|---|---|
| `JWT_SECRET` | `Backend/.env` | Signs login tokens **and** Gmail OAuth state. Generate it; never reuse a guessable string. |
| `TOKEN_ENCRYPTION_KEY` | `Backend/.env` | 64 hex characters. **Generate once and never change it** — changing it makes stored Gmail tokens undecryptable. |
| `INTERNAL_API_KEY` | **both** `.env` files | Shared secret between Node and Python. Must match. |
| `OPENROUTER_API_KEY` | `freelance-assistant-ai/.env` | Without it the app runs in mock mode and labels every generated document as a demo. |
| `RAPIDAPI_KEY` | `Backend/.env` | Job discovery. Without it, `JSEARCH_MODE=mock` serves fixtures. |
| `GOOGLE_CLIENT_ID` / `_SECRET` | `Backend/.env` | Gmail OAuth. Optional — the rest of the app works without it. |

The app is designed to run with **none** of the third-party keys set. Every
integration has a mock mode, and mock output is labelled as such on screen so
nobody mistakes a fixture for a real result.

---

## Deployment

**Full step-by-step guide: [`docs/DEPLOY.md`](docs/DEPLOY.md)** — a single EC2
instance, a FreeDNS subdomain and HTTPS, with the instance sizing worked out
and the two things that behave differently on a server called out.

Ready-made files live in [`deploy/`](deploy/): a validated Nginx site config,
a pm2 process file for both services, and `setup-server.sh`, which installs
every runtime on a fresh Ubuntu 24.04 box.

### Before you push to GitHub

```bash
git status --porcelain | grep -E "\.env$|wwebjs"   # must print nothing
```

`.gitignore` already excludes `.env`, `.wwebjs_auth/` (an authenticated
WhatsApp session in file form), `node_modules/` and uploaded resumes. Check it
anyway: a secret in a public repo's history is not removed by deleting the file
in a later commit.

If a key has ever been committed, **rotate it** rather than rewriting history.

### On a server

```
                 ┌──────────────────────────┐
  :443 ─────────▶│  Nginx                   │
                 │   /        → static dist │
                 │   /api     → :5000       │
                 └────────────┬─────────────┘
                              │ localhost only
                    ┌─────────┴─────────┐
                    │  Node :5000       │
                    │  Python :8000     │  ← 127.0.0.1, never exposed
                    │  PostgreSQL :5432 │
                    └───────────────────┘
```

Build the frontend (`npm run build`) and let Nginx serve `dist/`. Keep both
backend services under a process manager (`pm2` or systemd) so they restart on
reboot. Terminate TLS at Nginx with Let's Encrypt.

Production values that must change:

| Variable | Production value |
|---|---|
| `NODE_ENV` | `production` |
| `FRONTEND_URL` | `https://your-domain` — this is the CORS origin |
| `GOOGLE_REDIRECT_URI` | `https://your-domain/api/emails/oauth/callback`, and the **same string** registered in Google Cloud Console |
| `MAIL_TRANSPORT` | `smtp` — `console` only prints OTPs to the terminal |
| `AUTO_APPLY_HEADLESS` | `true` on a server with no display |

### Two caveats worth knowing before you deploy

**Auto-Apply changes meaning on a server.** It opens a browser window for the
user to finish and submit the form. That works because, in a local
installation, the backend runs on the same machine as the person using it. On a
hosted deployment the window opens on the server and nobody sees it. Either
keep Auto-Apply for local installs, or reduce it on the hosted build to the
scan-and-review step, which still works and is still useful.

**WhatsApp needs a persistent filesystem and a real Chrome.** The session lives
on disk; a container that restarts with a fresh filesystem will ask for a new
QR scan every time.

---

## Testing

```bash
cd Backend              && npm test     # 794 across 8 suites
cd freelance-assistant-ai && python test_prompts.py && python test_gateway.py && python test_config.py   # 380
python docs/browser-tests/ui_m910.py    # 100 across 3 suites, real Chromium
```

| Suite | Tests |
|---|---:|
| Node — API and integration, 8 suites | 794 |
| Python — prompts, gateway, config | 380 |
| Playwright — real browser, 3 suites | 100 |
| **Total** | **1,274** |

Nothing in the suite depends on a live third-party account. Three fakes stand
in for the services that cannot be called from a test:

- `scripts/fake_openrouter.py` — a scriptable LLM, so every failure class in
  the fallback chain can be exercised without spending a request. It also
  records the prompts it receives, which is how the Junni tests prove the model
  was sent **this user's** rows and no one else's.
- `scripts/fake_gmail.js` — a scriptable Gmail, reached through a `rootUrl`
  override. No test ever sends real email.
- `scripts/test_form_server.js` — a genuine application form with one of every
  field type, plus three traps, including a form that calls `submit()` from its
  own input handler. The Auto-Apply suite reads the submission counter
  afterwards, so **"it did not submit" is a measured fact rather than an
  assumption**.

---

## Project structure

```
Backend/                       Node.js API
├── config/                    Database pool
├── controllers/               HTTP in, HTTP out
├── services/                  Business rules
├── repositories/              SQL, one per table
├── middleware/                Auth, uploads, rate limits, errors
├── migrations/                14 versioned SQL migrations
└── scripts/                   migrate · doctor · fakes · 8 test suites

freelance-assistant-ai/        Python AI service
├── main.py                    FastAPI routes
├── extractor.py               PDF text extraction
├── skill_extractor.py         spaCy phrase matching
├── matcher.py                 Hybrid scoring
├── llm_gateway.py             OpenRouter gateway + fallback
└── prompts.py                 Grounded prompts + validation

freelance-ai-frontend/         React client
└── src/
    ├── pages/                 12 pages
    ├── components/ui/         Design system primitives
    ├── context/               Auth · Theme
    └── index.css              Tokens, both themes

deploy/                        Production deployment
├── nginx-meridian.conf        Validated Nginx site
├── ecosystem.config.cjs       pm2, both services
└── setup-server.sh            One-time Ubuntu 24.04 preparation

docs/
├── SETUP.md                   Detailed local setup and troubleshooting
├── DEPLOY.md                  AWS EC2 + FreeDNS, step by step
└── browser-tests/             Playwright suites
```

---

## Design system — "Ink, Bone & Evergreen"

The interface was built on a design system of its own rather than a theme
picked off a shelf.

Meridian is a career tool: the person using it is usually anxious, short of
time, and about to put their name in front of a stranger. That moment deserves
something composed, not a technology demo.

| | |
|---|---|
| **Display** | Instrument Serif — editorial, with a true italic for the one emphasised word in a headline |
| **Interface** | Inter Variable |
| **Figures** | JetBrains Mono, tabular — scores and counts stay aligned as values change |
| **Surfaces** | Flat, hairline borders, three radii. No backdrop blur anywhere |
| **Dark** | Warm near-black `#0B0B0C`, not blue-black |
| **Light** | Bone `#FAF9F6`, not white — paper has a temperature |
| **Accent** | Evergreen. One colour, solid, no gradients |
| **Marks** | Drawn as SVG, ~1 KB each, filled from the accent tokens so they follow the theme |

All three typefaces are self-hosted through npm, not fetched from Google. A
third-party request on first paint is a render-blocking dependency on someone
else's uptime.

Motion is restrained: sections fade up 10px once on mount, lists stagger by
35ms, bars grow from zero. Nothing loops except two slow breathing glows, and
`prefers-reduced-motion` turns all of it off.

---

## Known limitations

Recorded plainly rather than quietly worked around.

1. **Auto-Apply needs the backend on the user's own machine.** It opens a
   browser window for the user to finish; on a hosted deployment that window
   opens on the server. See [Deployment](#two-caveats-worth-knowing-before-you-deploy).

2. **WhatsApp ingestion uses an unofficial library.** `whatsapp-web.js`
   automates WhatsApp Web, which is against Meta's terms. The number used can
   be banned. The UI says so, and the feature is read-only — but use a
   secondary number, never a primary one.

3. **The free LLM tier is an account-wide counter.** Every `:free` model on
   OpenRouter shares one daily allowance, which is why email classification is
   one batched request per sync rather than one per email, and why generation
   routes are rate-limited.

4. **Modules 9 and 10 added no database tables** — browser sessions and chat
   history are deliberately not persisted.

5. **PostgreSQL rather than SQL Server**, which the original proposal named.
   Sharing one database between a Node service and a Python service is cleaner
   with `pg` and `psycopg2` than with an ODBC layer.

A full account of every defect found and fixed during development, with the
reasoning, is in [`CHANGELOG_FIXES.md`](CHANGELOG_FIXES.md).

---

## Roadmap

- [ ] Mobile client covering the eight modules that do not need a server-side
      browser
- [ ] Server-side PDF export endpoint, so the browser's print dialog is not on
      the critical path
- [x] ~~Deployment guide and server configuration~~ — [`docs/DEPLOY.md`](docs/DEPLOY.md)
- [ ] Dockerised deployment
- [ ] Redis-backed rate limiting, for more than one Node process

---

## Team

Final year project, BS Computer Science, **SZABIST Karachi**.

| | |
|---|---|
| **Abdul Wajid** | Backend, AI service, frontend |
| **Junaid Bin Waqar** | Backend, AI service, frontend |
| **Supervisor** | Dr. Muhammad Danish Khan |

---

## License

[MIT](LICENSE) — see the file for terms.

Third-party services (OpenRouter, RapidAPI JSearch, Google Gmail API) are
subject to their own terms. `whatsapp-web.js` is an unofficial library and is
not endorsed by WhatsApp or Meta.
