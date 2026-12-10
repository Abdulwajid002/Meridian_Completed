"""
Environment reading that treats "set but empty" as "not set".

WHY THIS EXISTS — A BUG THIS PROJECT ACTUALLY SHIPPED

`os.getenv("X", default)` returns the default only when X is ABSENT. If X is
present but empty — which is exactly what `X=` on a line of a .env file
produces — it returns "". That is almost never what the caller wants, and it
broke generation in Module 6:

    OPENROUTER_BASE_URL=            # in .env, meaning "use the default"

    os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
    -> ""                           # NOT the default

    "" + "/chat/completions"
    -> "/chat/completions"          # no scheme

    requests.post("/chat/completions")
    -> InvalidURL: No scheme supplied

The chain then tried all three models, failed identically on each, and
reported "Could not reach OpenRouter. Check the internet connection" — which
sent the reader looking at their network instead of at one empty line in a
config file.

Two things made it worse, both worth remembering:

  * The project's own .env.example wrote `OPENROUTER_BASE_URL=` and commented
    "leave blank in normal use". The documentation instructed the user into
    the bug.
  * The tests never caught it, because every test either set the variable to a
    real URL (pointing at the fake provider) or ran in mock mode, where the URL
    is never used. The one configuration a real user would have — key set,
    base URL blank — was the one combination untested.

The same pattern is worse for the numeric readers: `int("")` and `float("")`
raise ValueError, so a blank `LLM_TIMEOUT_SECONDS=` or `DB_PORT=` would crash
the service at import with a traceback that names neither the variable nor the
file.

So: every environment read in this service goes through the helpers below.
"""

from __future__ import annotations

import os


def env_str(name: str, default: str = "") -> str:
    """The variable's value, or `default` when it is absent, empty or whitespace."""
    value = os.getenv(name)
    if value is None:
        return default
    value = value.strip()
    return value if value else default


def env_int(name: str, default: int) -> int:
    """
    Integer value, or `default` when absent or blank.

    A malformed value raises with the variable's name in the message, rather
    than a bare ValueError from somewhere inside int().
    """
    raw = env_str(name)
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError as e:
        raise ValueError(
            f"{name} must be a whole number, but is '{raw}'. "
            f"Fix it in freelance-assistant-ai/.env or remove the line to use {default}."
        ) from e


def env_float(name: str, default: float) -> float:
    """Float value, or `default` when absent or blank."""
    raw = env_str(name)
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError as e:
        raise ValueError(
            f"{name} must be a number, but is '{raw}'. "
            f"Fix it in freelance-assistant-ai/.env or remove the line to use {default}."
        ) from e


def env_bool(name: str, default: bool = False) -> bool:
    """Truthy value, or `default` when absent or blank. Accepts 1/true/yes/on."""
    raw = env_str(name).lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "on")
