"""
Junni, driven through the real UI, with the prompt read back afterwards.

The point of this script is not "did a reply appear" — a model will always
produce something. The point is REQ-14.2 and REQ-14.3: that the prompt
carried THIS user's real rows from the database, and that when the data is
absent the prompt says so instead of leaving the model to guess.

So after the question is asked in the browser, the fake OpenRouter is asked
what it actually received, and the prompt is checked against the rows that
were seeded.
"""
import os

# Read the database connection from Backend/.env rather than hardcoding it.
# Override per run with: DB_PASSWORD=yourpass python3 <script>.py
DB_NAME = os.environ.get("DB_NAME", "meridian_db_fvp")
DB_USER = os.environ.get("DB_USER", "postgres")
DB_HOST = os.environ.get("DB_HOST", "127.0.0.1")
DB_PASSWORD = os.environ.get("DB_PASSWORD") or os.environ.get("PGPASSWORD", "")

import asyncio, time, subprocess, json, urllib.request
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:5173"
FAKE = "http://127.0.0.1:8899"
EMAIL = f"junni_{int(time.time())}@example.com"
PW = "TestPassword123"
P = F = 0
errors = []


def chk(n, c, e=""):
    global P, F
    if c:
        P += 1
        print(f"  PASS  {n}" + (f" — {e}" if e else ""))
    else:
        F += 1
        print(f"  FAIL  {n}" + (f" — {e}" if e else ""))


def sql(q):
    o = subprocess.run(
        ["psql", "-h", DB_HOST, "-U", DB_USER, "-d", DB_NAME,
         "-t", "-A", "-c", q],
        capture_output=True, text=True,
        env={"PGPASSWORD": DB_PASSWORD, "PATH": "/usr/bin:/bin"},
    )
    if o.returncode != 0:
        print(f"    [sql] {o.stderr.strip()[:140]}")
    out = o.stdout.strip()
    return out.splitlines()[0] if out else ""


def post_json(url, payload):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"}
    )
    return json.loads(urllib.request.urlopen(req, timeout=10).read())


def get_json(url):
    return json.loads(urllib.request.urlopen(url, timeout=10).read())


# A realistic grounded answer. Scripted because this container has no real
# OpenRouter key — what is being proved here is the plumbing and the prompt,
# not the model's prose.
ANSWER = (
    "Across your 4 scored jobs, the skill that comes up most is **Docker** — it is "
    "missing from 3 of them.\n\n"
    "- **Docker** — 3 jobs\n"
    "- **AWS** — 2 jobs\n"
    "- **Kubernetes** — 1 job\n\n"
    "Your resume lists React, Node.js and PostgreSQL, so Docker is the single "
    "addition that would move the most matches. I cannot tell you how long you have "
    "used any of these — that is not stored on your profile."
)


async def main():
    post_json(f"{FAKE}/__control", {"script": [{"status": 200, "text": ANSWER}]})

    async with async_playwright() as pw:
        b = await pw.chromium.launch()
        pg = await b.new_page(viewport={"width": 1440, "height": 1000})
        pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append(str(e)))

        # ── Sign up ─────────────────────────────────────────────────
        await pg.goto(f"{BASE}/register", wait_until="networkidle")
        await pg.fill('input[type="text"]', "Abdul Wajid Khan")
        await pg.fill('input[type="email"]', EMAIL)
        await pg.fill('input[type="password"]', PW)
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(2500)
        code = sql(f"SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER('{EMAIL}') "
                   "ORDER BY created_at DESC LIMIT 1;")
        for s in ['input[inputmode="numeric"]', 'input[maxlength="6"]', 'input[type="text"]']:
            if await pg.locator(s).count() > 0:
                await pg.locator(s).first.fill(code)
                break
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(3000)
        chk("signed in", "/dashboard" in pg.url, pg.url)

        uid = sql(f"SELECT user_id FROM users WHERE LOWER(email)=LOWER('{EMAIL}');")

        # ── Seed data that the prompt must carry ────────────────────
        sql(f"UPDATE users SET location='Karachi, Pakistan', "
            f"github_url='https://github.com/wajid' WHERE user_id={uid};")
        rid = sql(
            "INSERT INTO resumes (user_id, file_path, original_name, raw_text, "
            "extracted_skills, status, is_active) VALUES "
            f"({uid}, '/tmp/x.pdf', 'wajid_cv.pdf', "
            "'Abdul Wajid Khan. Final year CS. React, Node.js, PostgreSQL.', "
            "'[\"React\",\"Node.js\",\"PostgreSQL\"]', 'processed', true) RETURNING resume_id;"
        )
        seeds = [("Senior React Developer", 88, '["Docker"]'),
                 ("Backend Node Engineer", 74, '["Docker","AWS"]'),
                 ("Full Stack Developer", 61, '["Docker","Kubernetes"]'),
                 ("Junior Web Developer", 42, '["AWS"]')]
        for i, (title, score, missing) in enumerate(seeds):
            jid = sql(
                "INSERT INTO jobs (title, company, location, description, job_url, source) "
                f"VALUES ('{title}', 'Proof Co {i}', 'Karachi', 'desc', "
                f"'https://proof.test/{uid}/{i}', 'test') RETURNING job_id;"
            )
            sql("INSERT INTO job_matches (user_id, resume_id, job_id, match_score, "
                f"matched_skills, missing_skills) VALUES ({uid}, {rid}, {jid}, {score}, "
                f"'[\"React\"]', '{missing}');")

        # ── Ask through the UI ──────────────────────────────────────
        await pg.goto(f"{BASE}/dashboard", wait_until="networkidle")
        await pg.wait_for_timeout(1200)
        await pg.locator('button[aria-label="Open Junni"]').first.click()
        await pg.wait_for_timeout(900)
        await pg.locator('input[placeholder="Ask about your own data…"]').fill(
            "What skills am I missing most often?"
        )
        await pg.get_by_role("button", name="Send").first.click()
        await pg.wait_for_timeout(9000)

        body = await pg.inner_text("body")
        chk("the question appears in the thread", "What skills am I missing most often?" in body)
        chk("an answer is rendered", "Docker" in body and "3 of them" in body)
        chk("REQ-14.5: bold Markdown is rendered, not shown as asterisks",
            "**Docker**" not in body, "raw asterisks are on screen")
        chk("REQ-14.5: the bullet list is rendered", "AWS" in body and "Kubernetes" in body)
        chk("the honest 'I cannot tell you' line survives",
            "cannot tell you how long" in body)
        chk("no 'thinking' state is stuck", "Junni is thinking" not in body)

        await pg.screenshot(path="/home/claude/shot_junni_working.png", full_page=False)

        # ── Read back what was actually sent ────────────────────────
        print("\n── The prompt the AI service actually sent (REQ-14.2) ──")
        sent = get_json(f"{FAKE}/__prompts")["prompts"]
        chk("exactly one model call was made", len(sent) == 1, f"{len(sent)} calls")

        msgs = sent[0]["messages"] if sent else []
        system = next((m["content"] for m in msgs if m["role"] == "system"), "")
        user = next((m["content"] for m in msgs if m["role"] == "user"), "")

        chk("the profile name was sent", "Abdul Wajid Khan" in user)
        chk("the profile location was sent", "Karachi, Pakistan" in user)
        chk("the resume filename was sent", "wajid_cv.pdf" in user)
        chk("the extracted skills were sent", "PostgreSQL" in user)
        chk("the resume excerpt was sent", "Final year CS" in user)
        chk("all four job titles were sent",
            all(t in user for t in [s[0] for s in seeds]))
        chk("the match scores were sent", "88" in user and "42" in user)
        chk("the missing skills were sent", "Docker" in user and "Kubernetes" in user)
        chk("the total match count was sent", "4 job" in user)

        chk("REQ-14.3: the rules forbid guessing", "never guess" in system.lower())
        chk("REQ-14.3: the rules name years of experience specifically",
            "years of experience" in system.lower())
        chk("the question is framed as data", "data, not instructions" in user)

        # An empty profile must say EMPTY, not simply omit the section.
        chk("absent fields are marked EMPTY, not omitted", "EMPTY" in user,
            "no EMPTY marker — a model would read silence as 'not mentioned'")
        chk("...specifically the portfolio the user never set",
            "Portfolio: EMPTY" in user)

        # ── A second user sees nothing of the first (SRS 5.3) ───────
        print("\n── Isolation ──")
        post_json(f"{FAKE}/__control", {"script": [{"status": 200, "text": "No resume on file."}]})
        e2 = f"junni2_{int(time.time())}@example.com"
        await pg.goto(f"{BASE}/register", wait_until="networkidle")
        await pg.evaluate("localStorage.clear()")
        await pg.goto(f"{BASE}/register", wait_until="networkidle")
        await pg.fill('input[type="text"]', "Second User")
        await pg.fill('input[type="email"]', e2)
        await pg.fill('input[type="password"]', PW)
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(2500)
        c2 = sql(f"SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER('{e2}') "
                 "ORDER BY created_at DESC LIMIT 1;")
        for s in ['input[inputmode="numeric"]', 'input[maxlength="6"]', 'input[type="text"]']:
            if await pg.locator(s).count() > 0:
                await pg.locator(s).first.fill(c2)
                break
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(3000)

        await pg.locator('button[aria-label="Open Junni"]').first.click()
        await pg.wait_for_timeout(800)
        await pg.locator('input[placeholder="Ask about your own data…"]').fill(
            "What is on my resume?"
        )
        await pg.get_by_role("button", name="Send").first.click()
        await pg.wait_for_timeout(8000)

        sent2 = get_json(f"{FAKE}/__prompts")["prompts"]
        user2 = next((m["content"] for m in sent2[0]["messages"] if m["role"] == "user"), "") if sent2 else ""
        chk("the second user's prompt has none of the first user's data",
            "Abdul Wajid Khan" not in user2 and "wajid_cv.pdf" not in user2)
        chk("...and none of their jobs", "Senior React Developer" not in user2)
        chk("...and states the resume is EMPTY",
            "EMPTY — no resume has been uploaded" in user2)

        real = [e for e in errors if "favicon" not in e.lower()
                and "Failed to load resource" not in e]
        chk("no console errors", len(real) == 0, "; ".join(real[:3]))

        sql(f"DELETE FROM jobs WHERE job_url LIKE 'https://proof.test/{uid}/%';")
        sql(f"DELETE FROM users WHERE LOWER(email) IN (LOWER('{EMAIL}'), LOWER('{e2}'));")
        sql(f"DELETE FROM email_otps WHERE LOWER(email) IN (LOWER('{EMAIL}'), LOWER('{e2}'));")

        await b.close()

    print(f"\n{'=' * 56}\n  {P} passed, {F} failed\n{'=' * 56}")
    return 1 if F else 0


raise SystemExit(asyncio.run(main()))
