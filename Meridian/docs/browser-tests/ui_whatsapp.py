"""Verify the sidebar WhatsApp entry opens the section on the Jobs page."""
import os

# Read the database connection from Backend/.env rather than hardcoding it.
# Override per run with: DB_PASSWORD=yourpass python3 <script>.py
DB_NAME = os.environ.get("DB_NAME", "meridian_db_fvp")
DB_USER = os.environ.get("DB_USER", "postgres")
DB_HOST = os.environ.get("DB_HOST", "127.0.0.1")
DB_PASSWORD = os.environ.get("DB_PASSWORD") or os.environ.get("PGPASSWORD", "")

import asyncio, time, subprocess
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:5173"
EMAIL = f"wa_ui_{int(time.time())}@example.com"
PW = "TestPassword123"
errors = []
P = F = 0

def chk(n, c, e=""):
    global P, F
    if c: P += 1; print(f"  PASS  {n}" + (f" — {e}" if e else ""))
    else: F += 1; print(f"  FAIL  {n}" + (f" — {e}" if e else ""))

def sql(q):
    o = subprocess.run(["psql","-h","127.0.0.1","-U","postgres","-d",DB_NAME,"-t","-A","-c",q],
        capture_output=True, text=True, env={"PGPASSWORD": DB_PASSWORD, "PATH": "/usr/bin:/bin"})
    return o.stdout.strip()

async def main():
    async with async_playwright() as pw:
        b = await pw.chromium.launch()
        pg = await b.new_page(viewport={"width":1440,"height":1000})
        pg.on("console", lambda m: errors.append(f"{m.type}: {m.text}") if m.type=="error" else None)
        pg.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

        await pg.goto(f"{BASE}/register", wait_until="networkidle")
        await pg.fill('input[type="text"]', "WA UI")
        await pg.fill('input[type="email"]', EMAIL)
        await pg.fill('input[type="password"]', PW)
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(2500)
        code = sql(f"SELECT otp_code FROM email_otps WHERE LOWER(email)=LOWER('{EMAIL}') ORDER BY created_at DESC LIMIT 1;")
        for s in ['input[inputmode="numeric"]','input[maxlength="6"]','input[type="text"]']:
            if await pg.locator(s).count() > 0:
                await pg.locator(s).first.fill(code); break
        await pg.click('button[type="submit"]')
        await pg.wait_for_timeout(3000)
        chk("logged in", "/dashboard" in pg.url, pg.url)

        print("\n[1] Sidebar entry")
        body = await pg.inner_text("body")
        chk("WhatsApp Leads appears in the sidebar", "WhatsApp Leads" in body)
        btn = pg.get_by_role("button", name="WhatsApp Leads")
        cnt = await btn.count()
        chk("the entry is a button", cnt > 0, f"{cnt} found")
        if cnt:
            chk("the entry is NOT disabled (no lock)", not await btn.first.is_disabled())

        print("\n[2] Clicking it opens the section")
        if cnt:
            await btn.first.click()
            await pg.wait_for_timeout(2500)
            chk("navigated to the Jobs page", "/jobs" in pg.url, pg.url)
            chk("the hash is set", "#whatsapp" in pg.url, pg.url)
            body = await pg.inner_text("body")
            chk("the section header is visible", "WhatsApp job leads" in body)
            # Expanded content only renders when open
            chk("the section is EXPANDED, not collapsed", "Read-only." in body)
            chk("the connect button is shown", "Connect WhatsApp" in body)
            chk("the paste box is shown", "paste a job post" in body.lower())
            chk("the ban warning is shown", "secondary number" in body)
            await pg.screenshot(path="/home/claude/shot_whatsapp.png", full_page=True)

        print("\n[3] Paste a job post through the real pipeline")
        ta = pg.locator("#wa-test")
        if await ta.count():
            await ta.fill("Urgent hiring React developer for remote contract. Send CV to hr@acme.pk or whatsapp 0300-1234567. Budget 90k per month.")
            await pg.get_by_role("button", name="Process this message").first.click()
            await pg.wait_for_timeout(9000)
            body = await pg.inner_text("body")
            seen = sql("SELECT COUNT(*) FROM whatsapp_jobs;")
            chk("the message reached the database", int(seen or 0) > 0, f"{seen} rows")
            chk("an outcome is reported", any(w in body for w in
                ["Saved as a job lead","Not a job post","Filtered before","Could not extract"]),
                body[:120] if "outcome" not in body else "")
            await pg.screenshot(path="/home/claude/shot_whatsapp_lead.png", full_page=True)
        else:
            chk("the paste box exists", False)

        print("\n[4] Console")
        real = [e for e in errors if "favicon" not in e.lower()]
        chk("no console errors", len(real)==0, "; ".join(real[:3]))
        await b.close()
    print(f"\n{'='*52}\n  {P} passed, {F} failed\n{'='*52}")
    return 1 if F else 0

raise SystemExit(asyncio.run(main()))
