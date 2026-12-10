"""
Configuration tests — run offline, no database, no network, no API key.

    cd freelance-assistant-ai
    python test_config.py

WHY THESE EXIST

Module 6 shipped a bug that every other test missed: a blank
`OPENROUTER_BASE_URL=` line in .env made os.getenv return "" instead of the
default, so every generation failed with a scheme-less URL and reported
"Could not reach OpenRouter. Check the internet connection."

The tests did not catch it because they only ever ran in two configurations:
base URL pointing at the local fake provider, or mock mode where the URL is
never used. The configuration a real user actually has — API key set, base URL
left blank as .env.example instructs — was the one combination never exercised.

So this file tests the configuration layer itself, with the blank-value cases
first. They are cheap, they need nothing running, and they cover the class of
mistake that is invisible in a passing test suite but breaks the app on a
different machine.
"""

import sys

import env_utils

passed = failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}  {detail}")


def with_env(**pairs):
    """Set env vars for one case. A value of None removes the variable."""
    import os

    for k, v in pairs.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


print("\n=== env_utils: blank means 'use the default' ===")

with_env(X_TEST=None)
check("absent -> default", env_utils.env_str("X_TEST", "fallback") == "fallback")

with_env(X_TEST="")
check("empty -> default", env_utils.env_str("X_TEST", "fallback") == "fallback",
      repr(env_utils.env_str("X_TEST", "fallback")))

with_env(X_TEST="   ")
check("whitespace-only -> default", env_utils.env_str("X_TEST", "fallback") == "fallback")

with_env(X_TEST="  real  ")
check("value is trimmed", env_utils.env_str("X_TEST", "fallback") == "real")

with_env(X_NUM=None)
check("env_int absent -> default", env_utils.env_int("X_NUM", 42) == 42)
with_env(X_NUM="")
check("env_int empty -> default (no ValueError)", env_utils.env_int("X_NUM", 42) == 42)
with_env(X_NUM="7")
check("env_int parses", env_utils.env_int("X_NUM", 42) == 7)

with_env(X_NUM="not-a-number")
try:
    env_utils.env_int("X_NUM", 42)
    check("env_int rejects garbage", False, "accepted it")
except ValueError as e:
    check("env_int rejects garbage", True)
    check("error names the variable", "X_NUM" in str(e), str(e))
    check("error names the file to fix", ".env" in str(e))

with_env(X_FLT="")
check("env_float empty -> default (no ValueError)", env_utils.env_float("X_FLT", 1.5) == 1.5)
with_env(X_FLT="2.5")
check("env_float parses", env_utils.env_float("X_FLT", 1.5) == 2.5)

with_env(X_B="")
check("env_bool empty -> default", env_utils.env_bool("X_B", True) is True)
with_env(X_B="yes")
check("env_bool truthy", env_utils.env_bool("X_B", False) is True)
with_env(X_B="0")
check("env_bool falsy", env_utils.env_bool("X_B", True) is False)

for k in ("X_TEST", "X_NUM", "X_FLT", "X_B"):
    with_env(**{k: None})


print("\n=== the exact bug: blank OPENROUTER_BASE_URL ===")

import llm_gateway as gw  # noqa: E402

with_env(OPENROUTER_BASE_URL="")
url = gw._base_url()
check("blank base URL falls back to the real API", url == "https://openrouter.ai/api/v1", url)
check("resolved URL has a scheme", url.startswith("https://"), url)
check(
    "the composed endpoint is a valid absolute URL",
    f"{gw._base_url()}/chat/completions" == "https://openrouter.ai/api/v1/chat/completions",
    f"{gw._base_url()}/chat/completions",
)

with_env(OPENROUTER_BASE_URL="   ")
check("whitespace base URL also falls back", gw._base_url() == "https://openrouter.ai/api/v1")

with_env(OPENROUTER_BASE_URL=None)
check("absent base URL falls back", gw._base_url() == "https://openrouter.ai/api/v1")

with_env(OPENROUTER_BASE_URL="http://127.0.0.1:8899/")
check("a real override is honoured", gw._base_url() == "http://127.0.0.1:8899", gw._base_url())
check("a trailing slash is stripped", not gw._base_url().endswith("/"))
with_env(OPENROUTER_BASE_URL=None)


print("\n=== every blank line in .env.example is survivable ===")
# .env.example ships several variables with no value, each meaning "use the
# default". Each one is checked here, because that file is what a new
# installation is built from.

with_env(LLM_MODE="", OPENROUTER_API_KEY=None)
check("blank LLM_MODE with no key -> mock", gw._mode() == "mock", gw._mode())

with_env(LLM_MODE="", OPENROUTER_API_KEY="sk-or-v1-x")
check("blank LLM_MODE with a key -> live", gw._mode() == "live", gw._mode())

with_env(LLM_MODE="  ", OPENROUTER_API_KEY="sk-or-v1-x")
check("whitespace LLM_MODE with a key -> live", gw._mode() == "live", gw._mode())

with_env(LLM_MODE="mock")
check("explicit mock still wins over a set key", gw._mode() == "mock", gw._mode())

with_env(LLM_TIMEOUT_SECONDS="")
check("blank timeout -> 90s (no crash)", gw._timeout() == 90.0, gw._timeout())
with_env(LLM_TIMEOUT_SECONDS="30")
check("timeout override honoured", gw._timeout() == 30.0)
with_env(LLM_TIMEOUT_SECONDS=None)

with_env(OPENROUTER_MODELS="")
check("blank model chain -> built-in defaults", gw._models() == gw.DEFAULT_MODELS)
with_env(OPENROUTER_MODELS="  ,  , ")
check("chain of only separators -> defaults", gw._models() == gw.DEFAULT_MODELS, gw._models())
with_env(OPENROUTER_MODELS="a/one:free, b/two:free")
check("chain is split and trimmed", gw._models() == ["a/one:free", "b/two:free"], gw._models())
with_env(OPENROUTER_MODELS=None)

with_env(OPENROUTER_SITE_URL="", OPENROUTER_APP_NAME="")
check("blank attribution headers do not break the chain", gw._models() == gw.DEFAULT_MODELS)
with_env(OPENROUTER_SITE_URL=None, OPENROUTER_APP_NAME=None)


print("\n=== database settings ===")

import db  # noqa: E402

with_env(DB_PORT="", DB_HOST="", DB_USER="", DB_NAME="", DB_PASSWORD="")
s = db.db_settings()
check("blank DB_PORT -> 5432 (no crash)", s["port"] == 5432, s["port"])
check("blank DB_HOST -> localhost", s["host"] == "localhost", s["host"])
check("blank DB_USER -> postgres", s["user"] == "postgres", s["user"])
check("blank DB_NAME -> meridian_db_fvp", s["dbname"] == "meridian_db_fvp", s["dbname"])
check("blank DB_PASSWORD stays empty, not guessed", s["password"] == "", repr(s["password"]))

with_env(DB_PORT="5433", DB_NAME="other_db")
s = db.db_settings()
check("DB_PORT override honoured", s["port"] == 5433)
check("DB_NAME override honoured", s["dbname"] == "other_db")

with_env(DB_PORT="not-a-port")
try:
    db.db_settings()
    check("malformed DB_PORT is rejected", False, "accepted it")
except ValueError as e:
    check("malformed DB_PORT is rejected", True)
    check("error names DB_PORT", "DB_PORT" in str(e))

for k in ("DB_PORT", "DB_HOST", "DB_USER", "DB_NAME", "DB_PASSWORD"):
    with_env(**{k: None})


print("\n=== .env.example itself is a valid configuration ===")
# Loading .env.example and resolving every setting must not raise. If this
# fails, a brand-new checkout is broken before the user has typed anything.
from pathlib import Path  # noqa: E402

example = Path(__file__).parent / ".env.example"
if not example.is_file():
    print("  SKIP  .env.example not found")
else:
    blanks = []
    for line in example.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        if not value.strip():
            blanks.append(key.strip())

    print(f"        {len(blanks)} variable(s) ship blank: {', '.join(blanks)}")

    import os

    saved = {k: os.environ.get(k) for k in blanks}
    try:
        for k in blanks:
            os.environ[k] = ""
        gw._base_url()
        gw._models()
        gw._mode()
        gw._timeout()
        db.db_settings()
        check("every blank variable in .env.example resolves safely", True)
        check("base URL is still absolute with .env.example as-is",
              gw._base_url().startswith("https://"), gw._base_url())
    except Exception as e:  # noqa: BLE001
        check("every blank variable in .env.example resolves safely", False, f"{type(e).__name__}: {e}")
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


print(f"\n{'=' * 56}\n  {passed} passed, {failed} failed\n{'=' * 56}\n")
sys.exit(1 if failed else 0)
