# Browser tests

These drive the running app through a real Chromium with Playwright, and
check things the API suites cannot: that pages render, that the sidebar is
honest about what exists, that the notification badge appears and clears,
that Markdown is rendered rather than printed as asterisks, and that no page
throws in the console.

```bash
pip install playwright && playwright install chromium
```

The scripts read the database connection from the environment, so pass your
own password — the same one in `Backend/.env`:

```bash
DB_PASSWORD=your_db_password python3 docs/browser-tests/ui_m910.py
```

All three services must be running, plus the fakes:

```bash
cd Backend && node scripts/fake_openrouter.py 8899   # or python3
cd Backend && node scripts/fake_gmail.js 8898
cd Backend && node scripts/test_form_server.js 8897
cd Backend && npm run dev
cd freelance-assistant-ai && python main.py
cd freelance-ai-frontend && npm run dev
```

| Script | Tests | What it proves |
|---|---:|---|
| `ui_whatsapp.py` | 14 | Module 8's section opens from the sidebar; a pasted post runs the real pipeline |
| `ui_m910.py` | 59 | Modules 9 and 10 end to end, including a real scan of the local test form |
| `ui_junni_proof.py` | 26 | Junni's prompt actually carried this user's rows — see below |

## Why `ui_junni_proof.py` exists separately

"Did Junni reply?" proves nothing. A language model always replies, and it
will happily invent an answer from an empty prompt — which is exactly what
REQ-14.3 forbids.

So this script asks the question through the UI, then asks the fake
OpenRouter what it *actually received*, and checks the prompt against the
rows that were seeded: the profile name, the resume filename, the excerpt,
all four job titles, the scores, the missing skills. It then signs up a
second user and confirms none of the first user's data appears in theirs.

That is the difference between "the chat box works" and "the chat box is
grounded in this user's data and no one else's".

The reply text itself is scripted, because this environment has no real
OpenRouter key. What the script verifies is everything on *our* side of the
model call.
