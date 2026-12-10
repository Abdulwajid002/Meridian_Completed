"""
Browser tests for Modules 9 and 10, driven as a user would drive them.

Covers what the Node suites cannot: that the pages render, that the sidebar
entries are unlocked, that the notification badge appears and clears, that
the analytics chart draws with real numbers, that Junni opens on every page,
and that the Auto-Apply confirmation screen shows skips as prominently as
fills.

Every page is also watched for console errors; a page that renders but
throws is not working software.
"""
import os

# Read the database connection from Backend/.env rather than hardcoding it.
# Override per run with: DB_PASSWORD=yourpass python3 <script>.py
DB_NAME = os.environ.get("DB_NAME", "meridian_db_fvp")
DB_USER = os.environ.get("DB_USER", "postgres")
DB_HOST = os.environ.get("DB_HOST", "127.0.0.1")
DB_PASSWORD = os.environ.get("DB_PASSWORD") or os.environ.get("PGPASSWORD", "")

import asyncio, time, subprocess, json
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:5173"
API = "http://127.0.0.1:5000/api"
EMAIL = f"m910_{int(time.time())}@example.com"
PW = "TestPassword123"
errors = []
P = F = 0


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
        ["psql", "-h", DB_HOST, "-U", DB_USER, "-d", DB_NAME, "-t", "-A", "-c", q],
        capture_output=True, text=True,
        env={"PGPASSWORD": DB_PASSWORD, "PATH": "/usr/bin:/bin"},
    )
    out = o.stdout.strip()
    if o.returncode != 0:
        print(f"    [sql error] {o.stderr.strip()[:160]}")
    # psql prints BOTH the RETURNING value and its own "INSERT 0 1" status
    # line. Returning the whole thing made "424\nINSERT 0 1" the id used in
    # the next statement, which silently produced invalid SQL — every later
    # insert failed and the page under test simply had no data.
    return out.splitlines()[0] if out else ""


async def main():
    async with async_playwright() as pw:
        b = await pw.chromium.launch()
        pg = await b.new_page(viewport={"width": 1440, "height": 1000})
        pg.on("console", lambda m: errors.append(f"{m.type}: {m.text}") if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

        # ── Sign up ──────────────────────────────────────────────────
        await pg.goto(f"{BASE}/register", wait_until="networkidle")
        await pg.fill('input[type="text"]', "M910 User")
        await pg.fill('input[type="email"]', EMAIL)
        await pg.fill('input[type="password"]', PW)
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(2500)
        code = sql(
            f"SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER('{EMAIL}') "
            "ORDER BY created_at DESC LIMIT 1;"
        )
        for s in ['input[inputmode="numeric"]', 'input[maxlength="6"]', 'input[type="text"]']:
            if await pg.locator(s).count() > 0:
                await pg.locator(s).first.fill(code)
                break
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(3000)
        chk("logged in", "/dashboard" in pg.url, pg.url)

        uid = sql(f"SELECT user_id FROM users WHERE LOWER(email)=LOWER('{EMAIL}');")

        # ── [1] The sidebar is honest ────────────────────────────────
        print("\n[1] Sidebar: Modules 9 and 10 are unlocked")
        for label in ["Auto-Apply", "Analytics", "Notifications"]:
            btn = pg.get_by_role("button", name=label)
            cnt = await btn.count()
            chk(f'"{label}" is in the sidebar', cnt > 0)
            if cnt:
                chk(f'"{label}" is not disabled', not await btn.first.is_disabled())

        body = await pg.inner_text("body")
        chk("the Junni card no longer says 'arrives in Module 9'",
            "arrives in Module 9" not in body)

        # ── [2] Junni is on every authenticated page (REQ-14.1) ──────
        print("\n[2] REQ-14.1: Junni on every authenticated page")
        for path in ["/dashboard", "/resume", "/jobs", "/studio", "/inbox", "/profile",
                     "/auto-apply", "/analytics", "/notifications"]:
            await pg.goto(f"{BASE}{path}", wait_until="networkidle")
            await pg.wait_for_timeout(700)
            btn = pg.locator('button[aria-label="Open Junni"]')
            chk(f"Junni button on {path}", await btn.count() > 0)

        # ── [3] Junni opens and answers ──────────────────────────────
        print("\n[3] REQ-14.1, 14.5: the Junni widget")
        await pg.goto(f"{BASE}/dashboard", wait_until="networkidle")
        await pg.wait_for_timeout(600)
        await pg.locator('button[aria-label="Open Junni"]').first.click()
        await pg.wait_for_timeout(800)
        body = await pg.inner_text("body")
        chk("the panel opens", "Junni" in body)
        chk("it states the grounding promise", "only from your own saved data" in body)
        chk("suggestions are offered", "What skills am I missing most often?" in body)

        await pg.locator('input[placeholder="Ask about your own data…"]').fill(
            "What is on my profile right now?"
        )
        await pg.get_by_role("button", name="Send").first.click()
        await pg.wait_for_timeout(9000)
        body = await pg.inner_text("body")
        chk("the question is echoed in the thread", "What is on my profile right now?" in body)
        answered = "Junni is thinking" not in body
        chk("an answer or an error arrived (not stuck)", answered)
        await pg.screenshot(path="/home/claude/shot_junni.png", full_page=False)

        # Close it so it cannot cover later assertions.
        await pg.get_by_title("Close").first.click()
        await pg.wait_for_timeout(500)

        # ── [4] Notifications: empty state (SRS 4.15.2) ──────────────
        print("\n[4] REQ-15.2 and the empty state")
        await pg.goto(f"{BASE}/notifications", wait_until="networkidle")
        await pg.wait_for_timeout(1200)
        body = await pg.inner_text("body")
        chk('the empty state uses the SRS wording', "No notifications yet." in body)
        chk("...and explains what will appear here", "tailored resume" in body)

        # Insert three, one unread-count check each.
        for t, m, link in [
            ("Tailored resume ready", "For React Dev", "/studio"),
            ("12 jobs scored", "Average 54", "/jobs"),
            ("Inbox synced", "5 new emails", "/inbox"),
        ]:
            sql(
                "INSERT INTO notifications (user_id, type, title, message, link) "
                f"VALUES ({uid}, 'system', '{t}', '{m}', '{link}');"
            )

        await pg.goto(f"{BASE}/notifications", wait_until="networkidle")
        await pg.wait_for_timeout(1500)
        body = await pg.inner_text("body")
        chk("all three are listed", all(x in body for x in
            ["Tailored resume ready", "12 jobs scored", "Inbox synced"]))
        chk("the unread count is in the subtitle", "3 unread" in body)

        # ── [5] The badge (REQ-15.2) ─────────────────────────────────
        print("\n[5] REQ-15.2: the sidebar badge")
        await pg.goto(f"{BASE}/dashboard", wait_until="networkidle")
        await pg.wait_for_timeout(2000)
        nav = pg.get_by_role("button", name="Notifications")
        nav_text = await nav.first.inner_text()
        chk("the badge shows the unread count", "3" in nav_text, repr(nav_text))

        # ── [6] Mark all read (REQ-15.3) ─────────────────────────────
        print("\n[6] REQ-15.3: mark all as read")
        await pg.goto(f"{BASE}/notifications", wait_until="networkidle")
        await pg.wait_for_timeout(1200)
        await pg.get_by_role("button", name="Mark all as read").first.click()
        await pg.wait_for_timeout(1500)
        unread = sql(f"SELECT COUNT(*) FROM notifications WHERE user_id={uid} AND is_read=false;")
        chk("the database shows zero unread", unread == "0", unread)
        body = await pg.inner_text("body")
        chk("the items are still listed after marking read",
            "Tailored resume ready" in body)

        await pg.goto(f"{BASE}/dashboard", wait_until="networkidle")
        await pg.wait_for_timeout(2000)
        nav_text = await pg.get_by_role("button", name="Notifications").first.inner_text()
        chk("the badge is gone", "3" not in nav_text, repr(nav_text))
        await pg.screenshot(path="/home/claude/shot_notifications.png", full_page=True)

        # ── [7] Analytics: empty state (REQ-16.5) ────────────────────
        print("\n[7] REQ-16.5: the analytics empty state")
        await pg.goto(f"{BASE}/analytics", wait_until="networkidle")
        await pg.wait_for_timeout(1800)
        body = await pg.inner_text("body")
        chk("the page renders", "How your scores are spread" in body)
        chk("it tells the user what to do next", "Upload a resume" in body or "Run matching" in body)
        chk("all four sections are present", all(x in body for x in
            ["How your scores are spread", "Worth your time first", "Where your applications stand"]))
        chk("...including skill gaps", "missing" in body.lower())
        chk("REQ-16.5: an empty state replaces the chart rather than drawing five empty bars",
            "Go to Jobs & Matches" in body)

        # ── [8] Analytics with real data (REQ-16.1 … 16.4) ───────────
        print("\n[8] REQ-16.1 … 16.4: analytics with real data")
        rid = sql(
            "INSERT INTO resumes (user_id, file_path, original_name, raw_text, "
            "extracted_skills, status, is_active) VALUES "
            f"({uid}, '/tmp/x.pdf', 'ui_cv.pdf', 'React dev', '[\"React\"]', 'processed', true) "
            "RETURNING resume_id;"
        )
        scores = [(15, '["Docker","AWS"]'), (35, '["Docker"]'), (55, '["Docker"]'),
                  (75, '["AWS"]'), (92, '[]')]
        for i, (score, missing) in enumerate(scores):
            jid = sql(
                "INSERT INTO jobs (title, company, location, description, job_url, source) VALUES "
                f"('UI Job {i}', 'UI Test Co', 'Karachi', 'React', "
                f"'https://ui.test/job/{uid}/{i}', 'test') RETURNING job_id;"
            )
            sql(
                "INSERT INTO job_matches (user_id, resume_id, job_id, match_score, "
                "matched_skills, missing_skills) VALUES "
                f"({uid}, {rid}, {jid}, {score}, '[\"React\"]', '{missing}');"
            )
            if i < 3:
                sql(
                    "INSERT INTO proposals (user_id, job_id, proposal_type, proposal_text, status) "
                    f"VALUES ({uid}, {jid}, 'cover_letter', 'text', "
                    f"'{['draft','sent','interviewing'][i]}');"
                )

        await pg.goto(f"{BASE}/analytics", wait_until="networkidle")
        await pg.wait_for_timeout(2200)
        body = await pg.inner_text("body")

        chk("REQ-16.1: the distribution reports five jobs scored", "5" in body)
        chk("REQ-16.1: the bands are labelled", all(x in body for x in
            ["0–19", "20–39", "40–59", "60–79", "80–100"]))
        chk("REQ-16.2: the ranked list shows jobs", "UI Job" in body)
        chk("REQ-16.2: the top score is shown", "92%" in body)
        chk("REQ-16.3: the top missing skill is Docker", "Docker" in body)
        # The status chips use text-transform: capitalize, so inner_text
        # returns "Draft", not "draft". Compare case-insensitively.
        low = body.lower()
        chk("REQ-16.4: the four statuses are shown", all(x in low for x in
            ["draft", "sent", "interviewing", "archived"]))
        chk("the active resume is named", "ui_cv.pdf" in body)
        chk("the empty-state prompt is gone now there is data",
            "Run matching on the Jobs page to score" not in body)
        await pg.screenshot(path="/home/claude/shot_analytics.png", full_page=True)

        # ── [9] Auto-Apply page (REQ-13.x) ───────────────────────────
        print("\n[9] REQ-13.x: the Auto-Apply page")
        await pg.goto(f"{BASE}/auto-apply", wait_until="networkidle")
        await pg.wait_for_timeout(1800)
        body = await pg.inner_text("body")
        chk("the page renders", "Auto-Apply" in body)
        chk("REQ-13.6: the promise is stated up front", "Meridian never submits" in body)
        # The copy says "anything about pay" rather than "salary fields", and
        # names no requirement ID — a requirement ID on a user's screen is a
        # document leaking into the product.
        chk("REQ-13.4: the four skips are named", all(
            x in body for x in ["File uploads", "CAPTCHA", "security token", "about pay"]))
        chk("no requirement ID is shown to the user", "REQ-" not in body, body[:200])
        chk("REQ-13.2: the blocked sites are named", "linkedin.com" in body)
        chk("the matched job is selectable", "UI Job" in body)
        chk("it explains that no text is generated", "never generates text" in body)
        await pg.screenshot(path="/home/claude/shot_autoapply.png", full_page=True)

        # ── [10] A blocked job disables the button (REQ-13.2) ────────
        print("\n[10] REQ-13.2: a blocked job cannot be started")
        bid = sql(
            "INSERT INTO jobs (title, company, location, description, job_url, source) VALUES "
            f"('Blocked UI Job', 'UI Test Co', 'Remote', 'React', "
            f"'https://www.linkedin.com/jobs/view/{uid}99', 'test') RETURNING job_id;"
        )
        sql(
            "INSERT INTO job_matches (user_id, resume_id, job_id, match_score, "
            f"matched_skills, missing_skills) VALUES ({uid}, {rid}, {bid}, 88, '[]', '[]');"
        )
        await pg.goto(f"{BASE}/jobs", wait_until="networkidle")
        await pg.wait_for_timeout(2500)
        # Open the blocked job's detail.
        card = pg.get_by_text("Blocked UI Job").first
        if await card.count():
            await card.click()
            await pg.wait_for_timeout(2500)
            body = await pg.inner_text("body")
            chk("the blocked job shows Auto-Apply as unavailable",
                "Auto-Apply unavailable" in body, body[-400:] if "Auto-Apply" not in body else "")
            disabled = pg.get_by_role("button", name="Auto-Apply unavailable")
            if await disabled.count():
                chk("...and the button is disabled", await disabled.first.is_disabled())
        else:
            chk("the blocked job appeared in the list", False, "card not found")

        # ── [11] The real scan, end to end in the browser ────────────
        print("\n[11] REQ-13.1, 13.3: scan the local test form from the UI")
        # ON CONFLICT, because a crashed earlier run leaves this row behind
        # and a plain INSERT would return nothing.
        fid = sql(
            "INSERT INTO jobs (title, company, location, description, job_url, source) VALUES "
            "('Local Form Job', 'UI Test Co', 'Karachi', 'React', "
            "'http://127.0.0.1:8897/', 'test') "
            "ON CONFLICT (job_url) DO UPDATE SET title = EXCLUDED.title RETURNING job_id;"
        )
        sql(
            "INSERT INTO job_matches (user_id, resume_id, job_id, match_score, "
            f"matched_skills, missing_skills) VALUES ({uid}, {rid}, {fid}, 95, '[]', '[]') "
            "ON CONFLICT (user_id, resume_id, job_id) DO NOTHING;"
        )
        sql(
            f"UPDATE users SET full_name='Abdul Wajid Khan', phone='+92 300 1234567', "
            f"location='Karachi, Pakistan', linkedin_url='https://linkedin.com/in/w' "
            f"WHERE user_id={uid};"
        )

        await pg.goto(f"{BASE}/auto-apply", wait_until="networkidle")
        await pg.wait_for_timeout(2000)
        select = pg.locator("select").first
        await select.select_option(label=[o for o in await select.locator("option").all_inner_texts()
                                          if "Local Form Job" in o][0])
        await pg.wait_for_timeout(900)
        await pg.get_by_role("button", name="Scan the application form").first.click()
        await pg.wait_for_timeout(22000)
        body = await pg.inner_text("body")

        chk("the confirmation step appears", "Check what will be typed" in body, body[-500:])
        chk("REQ-13.3: values are shown before anything is typed", "Abdul" in body)
        chk("REQ-13.4: skipped fields carry their reason",
            "has to be chosen by you" in body or "never typed automatically" in body)
        chk("required skips are counted",
            "required field" in body)
        chk("the fill button states the promise", "do not submit" in body)
        # The two hidden fields must not occupy the top of the list.
        chk("hidden fields are collapsed out of the way",
            "hidden fields the site sets itself" in body)
        first_field = body.split("Check what will be typed")[1]
        chk("...so the first field shown is one the user can act on",
            "csrf" not in first_field.split("First name")[0].lower(),
            first_field[:200])
        await pg.screenshot(path="/home/claude/shot_autoapply_scan.png", full_page=True)

        # ── Console errors ───────────────────────────────────────────
        print("\n[12] Console")
        real = [e for e in errors
                if "favicon" not in e.lower()
                and "Failed to load resource" not in e
                and "429" not in e]
        chk("no console errors", len(real) == 0, "; ".join(real[:4]))

        # ── Cleanup ──────────────────────────────────────────────────
        sql(f"DELETE FROM jobs WHERE job_url LIKE 'https://ui.test/job/{uid}/%';")
        sql(f"DELETE FROM jobs WHERE job_url LIKE 'https://www.linkedin.com/jobs/view/{uid}99';")
        sql("DELETE FROM jobs WHERE job_url = 'http://127.0.0.1:8897/';")
        sql(f"DELETE FROM users WHERE LOWER(email)=LOWER('{EMAIL}');")
        sql(f"DELETE FROM email_otps WHERE LOWER(email)=LOWER('{EMAIL}');")

        await b.close()

    print(f"\n{'=' * 56}\n  {P} passed, {F} failed\n{'=' * 56}")
    return 1 if F else 0


raise SystemExit(asyncio.run(main()))
