"""
Live OpenRouter check — run this once after putting a real key in .env.

    cd freelance-assistant-ai
    python test_openrouter.py

It answers, in order:

  1. Is a key configured, and is it valid?
  2. How much of today's free allowance is left?
  3. Which models in OPENROUTER_MODELS actually work right now?
  4. Does a real generation come back with usable text?

WHAT THIS COSTS

Step 4 spends ONE request from the daily allowance. Step 3 spends one per
model it probes, and is skipped unless you pass --all-models, because the free
allowance is only 50 requests/day until $10 of credits has been purchased and
burning six of them on a smoke test is a poor trade.

    python test_openrouter.py              # ~1 request
    python test_openrouter.py --all-models # 1 + one per model in the chain

Nothing here touches the database, the backend, or the Meridian UI. It tests
the key and the models, nothing else.
"""

import os
import sys

from dotenv import load_dotenv

load_dotenv()

# Imported after load_dotenv() so the gateway sees the same .env the service
# will see at runtime.
from llm_gateway import (  # noqa: E402
    DEFAULT_MODELS,
    ERR_AUTH,
    ERR_BAD_REQUEST,
    ERR_CREDIT,
    ERR_RATE_LIMIT,
    LLMError,
    _models,
    _mode,
    check_key,
    generate_content,
)

GREEN, RED, YELLOW, DIM, RESET = "\033[32m", "\033[31m", "\033[33m", "\033[2m", "\033[0m"
if os.name == "nt" and not os.getenv("WT_SESSION"):
    GREEN = RED = YELLOW = DIM = RESET = ""

FIXES = {
    ERR_AUTH: [
        "Open openrouter.ai -> Settings -> Keys and check the key still exists.",
        "Copy it again — it is shown only once, and a truncated paste is the usual cause.",
        "Make sure OPENROUTER_API_KEY in freelance-assistant-ai/.env has no quotes and no trailing space.",
        "If the key was ever pasted into a chat, a screenshot or a commit, delete it and make a new one.",
    ],
    ERR_CREDIT: [
        "Add credits at openrouter.ai -> Settings -> Credits.",
        "A NEGATIVE balance blocks the free models too, not just paid ones.",
        "Buy $10 in ONE purchase: the fee has a $0.80 minimum, so two $5 top-ups cost double in fees.",
    ],
    ERR_RATE_LIMIT: [
        "The free allowance is 20 requests/minute and 50/day, shared across ALL ':free' models.",
        "It rises to 1,000/day once $10 of credits has ever been purchased.",
        "Adding more free models to the chain does NOT raise the daily cap.",
        "If you only hit the per-minute limit, waiting a minute is enough.",
    ],
    ERR_BAD_REQUEST: [
        "This is a bug in Meridian's request payload, not your configuration.",
        "Check that OPENROUTER_MODELS contains model ids, not display names.",
    ],
}


def line(char="-", n=68):
    print(char * n)


def tell(status, text, detail=""):
    mark = {"ok": f"{GREEN}  OK  {RESET}", "no": f"{RED} FAIL {RESET}", "warn": f"{YELLOW} WARN {RESET}"}[status]
    print(f"{mark} {text}" + (f"\n       {DIM}{detail}{RESET}" if detail else ""))


def advise(kind):
    for tip in FIXES.get(kind, ["Check freelance-assistant-ai/.env against .env.example."]):
        print(f"       {YELLOW}->{RESET} {tip}")


def main() -> int:
    all_models = "--all-models" in sys.argv
    problems = 0

    line("=")
    print("  Meridian — OpenRouter connection check")
    line("=")

    # ── 1. Configuration ────────────────────────────────────────────────
    print("\n[1] Configuration")

    key = os.getenv("OPENROUTER_API_KEY", "").strip()
    mode = _mode()
    chain = _models()

    if not key:
        tell("warn", "No OPENROUTER_API_KEY set — the service will run in MOCK mode.")
        print(f"\n       {DIM}Mock mode is fine for development: the Application Studio works")
        print(f"       end to end and returns clearly-labelled placeholder text.{RESET}")
        print(f"\n       {YELLOW}->{RESET} Get a key at openrouter.ai -> Settings -> Keys -> Create Key")
        print(f"       {YELLOW}->{RESET} Paste it into freelance-assistant-ai/.env as OPENROUTER_API_KEY=sk-or-v1-...")
        line("=")
        return 0

    # Never print the key. Shape only — enough to spot a truncated paste.
    if not key.startswith("sk-or-"):
        tell("warn", "The key does not start with 'sk-or-' — is it an OpenRouter key?", f"starts with: {key[:6]}...")
    else:
        tell("ok", f"Key is set ({len(key)} characters, starts sk-or-...)")

    if mode == "mock":
        tell("warn", "LLM_MODE=mock is set, so the key will NOT be used.", "Set LLM_MODE=live (or blank) for real output.")

    tell("ok", f"Fallback chain has {len(chain)} model(s)")
    for i, m in enumerate(chain, start=1):
        print(f"       {i}. {m}")

    if chain == DEFAULT_MODELS:
        print(f"       {DIM}(using the built-in default chain — OPENROUTER_MODELS is unset){RESET}")

    retired = [m for m in chain if "gemini-2.0-flash" in m]
    if retired:
        tell(
            "warn",
            "The chain still names a retired model.",
            f"{', '.join(retired)} — no provider has served it since July 2026. "
            "It will always fail; the chain will fall through to the next model.",
        )

    # ── 2. Account status ───────────────────────────────────────────────
    print("\n[2] Account status")

    status = check_key()
    if status.get("error"):
        tell("no", "Could not read the key's status.", status["error"])
        if status.get("error_kind"):
            advise(status["error_kind"])
        problems += 1
    else:
        tell("ok", f"Key is valid{' — label: ' + status['label'] if status.get('label') else ''}")

        quota = status.get("free_model_daily_requests")
        if isinstance(quota, dict):
            remaining = quota.get("remaining")
            limit = quota.get("limit")
            if remaining == 0:
                tell("no", f"Today's free allowance is exhausted (0 of {limit} left).")
                advise(ERR_RATE_LIMIT)
                problems += 1
            elif isinstance(remaining, int) and isinstance(limit, int) and remaining < limit * 0.2:
                tell("warn", f"Free allowance is nearly gone: {remaining} of {limit} left today.")
            else:
                tell("ok", f"Free allowance today: {remaining} of {limit} remaining")

            if limit == 50:
                print(
                    f"       {DIM}50/day is the un-funded tier. One $10 credit purchase raises it"
                    f"\n       to 1,000/day permanently, and ':free' models still cost $0 per token.{RESET}"
                )

        if status.get("is_free_tier") is False:
            tell("ok", "Account has credits, so paid models are available as a fallback.")

    # ── 3. Per-model probe ──────────────────────────────────────────────
    print("\n[3] Models")

    if not all_models:
        print(f"       {DIM}Skipped. Pass --all-models to probe each model individually")
        print(f"       (costs one request per model).{RESET}")
    else:
        working = 0
        for model in chain:
            try:
                res = generate_content(
                    system="Reply with exactly one word.",
                    user="Say OK",
                    max_tokens=10,
                    temperature=0,
                    models=[model],
                )
                tell("ok", f"{model}", f"answered in {res['attempts'][0]['ms']} ms")
                working += 1
            except LLMError as e:
                tell("no", f"{model}", e.message)
                if e.kind in (ERR_AUTH, ERR_CREDIT):
                    # Account-wide: every other model will say the same thing.
                    advise(e.kind)
                    problems += 1
                    break
        if working == 0:
            problems += 1
        elif working < len(chain):
            print(f"       {DIM}{working} of {len(chain)} models answered — the chain covers the rest.{RESET}")

    # ── 4. A real generation ────────────────────────────────────────────
    print("\n[4] End-to-end generation")

    if problems and not all_models:
        print(f"       {DIM}Skipped — fix the problems above first.{RESET}")
    else:
        try:
            res = generate_content(
                system=(
                    "You write application material grounded strictly in a candidate's resume. "
                    "You never invent facts."
                ),
                user=(
                    "Write two sentences for a backend developer applying to a Node.js role. "
                    "The resume says only: built REST endpoints in Express, used PostgreSQL. "
                    "Use [YOUR NAME] where a name is needed."
                ),
                max_tokens=160,
                temperature=0.4,
            )
            tell("ok", f"Generated {len(res['text'])} characters")
            print(f"       Model that answered : {res['model_used']}")
            if len(res["attempts"]) > 1:
                failed = [a for a in res["attempts"] if not a.get("ok")]
                print(f"       Fallback            : worked — {len(failed)} model(s) failed first")
                for a in failed:
                    print(f"         {DIM}{a['model']} -> {a.get('status')} {str(a.get('error', ''))[:70]}{RESET}")
            else:
                print("       Fallback            : not needed, first model answered")
            if res.get("usage"):
                u = res["usage"]
                print(
                    f"       Tokens              : {u.get('prompt_tokens')} in, "
                    f"{u.get('completion_tokens')} out"
                )
            print(f"\n{DIM}       --- sample output ---{RESET}")
            for ln in res["text"].splitlines()[:6]:
                print(f"       {ln}")
            print(f"{DIM}       ---------------------{RESET}")
        except LLMError as e:
            tell("no", "Generation failed.", e.message)
            advise(e.kind)
            problems += 1

    # ── Verdict ─────────────────────────────────────────────────────────
    print()
    line("=")
    if problems == 0:
        print(f"  {GREEN}Ready.{RESET} Start the AI service and the Application Studio will use the real models.")
        print("    cd freelance-assistant-ai && python main.py")
    else:
        print(f"  {RED}{problems} problem(s) found.{RESET} Fix the items marked above and run this again.")
        print("  Until then, set LLM_MODE=mock in .env to keep developing without a key.")
    line("=")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
