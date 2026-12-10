"""
OpenRouter LLM gateway — the single reusable content function (REQ-7.3).

WHY THIS FILE EXISTS

REQ-7.3: "The system shall send all AI requests through one OpenRouter-based
function with automatic fallback to other models."

So every AI feature in Meridian (cover letters, proposals, tailored resumes,
and later the Junni chatbot) calls generate_content() here. There is exactly
one place that knows the OpenRouter URL, the model order, the retry policy,
and the error wording. Nothing else in the codebase talks to an LLM.


THE FALLBACK POLICY, AND WHY IT IS NOT "RETRY EVERYTHING"

The naive version of this loop retries every model on every error. That is
wrong, and understanding why is the whole point of this file.

OpenRouter's failures fall into two groups:

  ACCOUNT-WIDE — the same answer will come back from every model, because the
  problem is the key or the balance, not the model:
      401  key invalid / revoked
      402  out of credit
      403  key not permitted to use this model family
  Falling back here is pure waste: it burns the daily request allowance (failed
  attempts still count against it) and delays the real error message by one
  timeout per model. These raise immediately.

  PER-MODEL — another model may well succeed, because the problem is this
  model or the provider currently serving it:
      429  rate limited (this model, or the free-tier cap)
      500-599  provider error, overloaded, or down
      timeout / connection reset
  These advance to the next model in the chain.

  OUR OWN BUG — 400 and 422 mean we sent a malformed request. Retrying an
  identical malformed request against four models produces four identical
  errors. These raise immediately so the bug surfaces during development.

One caveat worth knowing, because it surprises people: on OpenRouter the
free-tier request cap is an ACCOUNT-level counter shared by every model whose
id ends in ":free", not a per-model counter. So when the daily cap is what hit,
walking the chain of free models will not escape it. The chain still earns its
place — it covers a model being down, retired, or overloaded, which is the
common case — but it is not a way around the quota. When every model in the
chain has failed with 429 we say so plainly rather than blaming the last one.


MOCK MODE

LLM_MODE=mock returns deterministic placeholder text without any network call,
so the whole Application Studio can be developed and tested before a key
exists. Mock output is always tagged: the response carries is_mock=True and
model_used="mock", and the UI shows a MOCK badge.

That tagging is deliberate. Earlier in this project, sample jobs were stored
indistinguishably from live ones; the user clicked Apply and landed on
example.com. Unlabelled fake data is worse than no data, so mock output says
what it is at every layer.
"""

from __future__ import annotations

import time
from typing import Any

import requests

from env_utils import env_float, env_str

DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"


def _base_url() -> str:
    """
    Resolved per call, not at import, so the environment can change after the
    module is loaded. Overridable so the fallback loop can be tested against a
    local server returning controlled status codes — testing REQ-7.3's retry
    policy against the real API would be unreliable and would burn the daily
    allowance on deliberate failures.

    Uses env_str, not os.getenv: a blank `OPENROUTER_BASE_URL=` line in .env
    returns "" from os.getenv rather than the default, which produced a
    scheme-less URL and a misleading "check your internet connection" error on
    every generation. See env_utils for the full account.
    """
    return env_str("OPENROUTER_BASE_URL", DEFAULT_BASE_URL).rstrip("/")

# Chain used when OPENROUTER_MODELS is unset. All ":free" so that a fresh
# checkout costs nothing to run. The documented default from the SRS,
# google/gemini-2.0-flash-001, is deliberately NOT here: no provider has
# served it since July 2026, so it would fail on every call. See
# CHANGELOG_FIXES.md for the recorded deviation.
# Order matters, and it is not "biggest model first".
#
# Meridian's tasks are writing and reformatting, grounded in a resume that is
# already in the prompt. Nothing here needs multi-step reasoning. Dense
# instruction-tuned models are both more reliable at following a format (the
# tailored resume must come back as valid JSON) and cheaper in tokens, because
# they do not spend the budget thinking first.
#
# So the dense Gemma models lead, and Nemotron 3 Ultra — the largest and most
# capable of the free models, but a reasoning model — sits last as a
# high-quality backstop. Putting it first is what made tailored-resume
# generation fail while cover letters worked: it exhausted its token budget on
# internal reasoning and returned empty content.
DEFAULT_MODELS = [
    "google/gemma-4-31b-it:free",
    "google/gemma-4-26b-a4b-it:free",
    "nvidia/nemotron-3.5-lightning:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
]

# Error classes, so callers can map to REQ-7.6's four distinct messages
# without parsing strings.
ERR_AUTH = "auth"
ERR_CREDIT = "credit"
ERR_RATE_LIMIT = "rate_limit"
ERR_UNAVAILABLE = "unavailable"
ERR_BAD_REQUEST = "bad_request"
ERR_EMPTY = "empty"


class LLMError(Exception):
    """
    An LLM call that could not be completed.

    `kind` is one of the ERR_* constants above and drives REQ-7.6's distinct
    messaging. `attempts` records what happened per model, which is what makes
    the fallback visible in logs and in the FYP demo.
    """

    def __init__(self, kind: str, message: str, attempts: list[dict] | None = None):
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.attempts = attempts or []


def _models() -> list[str]:
    raw = env_str("OPENROUTER_MODELS")
    models = [m.strip() for m in raw.split(",") if m.strip()]
    return models or list(DEFAULT_MODELS)


def _mode() -> str:
    """
    live | mock.

    Defaults to mock when no key is configured rather than to live. A missing
    key should produce obviously-fake labelled output during development, not
    a wall of 401s.
    """
    explicit = env_str("LLM_MODE").lower()
    if explicit in ("live", "mock"):
        return explicit
    return "live" if env_str("OPENROUTER_API_KEY") else "mock"


def _timeout() -> float:
    return env_float("LLM_TIMEOUT_SECONDS", 90.0)


def _mock_text(system: str, user: str) -> str:
    """
    Deterministic stand-in. Echoes a little of the real prompt so that a
    developer can see the grounding data actually arrived, which is the thing
    worth checking before a key exists.
    """
    head = user.strip().splitlines()
    preview = next((ln.strip() for ln in head if ln.strip()), "(no prompt)")
    return (
        "[MOCK OUTPUT — no API key configured, nothing was sent to OpenRouter]\n\n"
        "This is placeholder text so the Application Studio can be tested "
        "end to end without spending a request.\n\n"
        f"Prompt first line: {preview[:200]}\n"
        f"System prompt length: {len(system)} characters\n"
        f"User prompt length: {len(user)} characters\n\n"
        "Set OPENROUTER_API_KEY in freelance-assistant-ai/.env and restart "
        "this service to get real output."
    )


def _classify(status: int, body: str) -> tuple[str, bool, str]:
    """
    Map an HTTP status to (kind, should_try_next_model, human message).

    The boolean is the important part — see the fallback policy at the top.
    """
    if status == 401:
        return (
            ERR_AUTH,
            False,
            "OpenRouter rejected the API key. Check OPENROUTER_API_KEY in "
            "freelance-assistant-ai/.env — it may be revoked or mistyped.",
        )
    if status == 402:
        return (
            ERR_CREDIT,
            False,
            "The OpenRouter account is out of credit, or its balance is negative. "
            "A negative balance also blocks the free models. Add credits at "
            "openrouter.ai/settings/credits.",
        )
    if status == 403:
        return (
            ERR_AUTH,
            False,
            "OpenRouter refused this key for this model. The key may have a "
            "model or spend restriction set on it.",
        )
    if status == 429:
        return (
            ERR_RATE_LIMIT,
            True,
            "Rate limited by OpenRouter. Free models share one account-wide "
            "allowance of 20 requests/minute and 50 requests/day (1,000 after "
            "$10 of credits has ever been purchased).",
        )
    if status in (400, 422):
        return (
            ERR_BAD_REQUEST,
            False,
            f"OpenRouter rejected the request as malformed (HTTP {status}). "
            f"This is a bug in our prompt payload, not a configuration problem. "
            f"Response: {body[:300]}",
        )
    if status == 404:
        # A retired model id. Worth falling through: the next model in the
        # chain is probably still alive. google/gemini-2.0-flash-001 is exactly
        # this case now.
        return (
            ERR_UNAVAILABLE,
            True,
            "OpenRouter does not recognise this model id. It may have been "
            "retired — check openrouter.ai/models.",
        )
    if status >= 500:
        return (
            ERR_UNAVAILABLE,
            True,
            f"OpenRouter or the upstream provider returned HTTP {status}.",
        )
    return (
        ERR_UNAVAILABLE,
        True,
        f"Unexpected response from OpenRouter (HTTP {status}): {body[:200]}",
    )


def generate_content(
    system: str,
    user: str,
    *,
    max_tokens: int = 1200,
    temperature: float = 0.4,
    models: list[str] | None = None,
) -> dict[str, Any]:
    """
    The one function every AI feature calls (REQ-7.3).

    Returns:
        {
          "text":        the generated content,
          "model_used":  which model actually answered ("mock" in mock mode),
          "is_mock":     True when no network call was made,
          "attempts":    [{model, status, ok, error, ms}, ...] in order tried,
          "usage":       OpenRouter's token counts, when it reports them,
        }

    Raises LLMError when no model could produce content.
    """
    if _mode() == "mock":
        return {
            "text": _mock_text(system, user),
            "model_used": "mock",
            "is_mock": True,
            "attempts": [{"model": "mock", "ok": True, "status": 200, "ms": 0}],
            "usage": None,
        }

    api_key = env_str("OPENROUTER_API_KEY")
    if not api_key:
        raise LLMError(
            ERR_AUTH,
            "OPENROUTER_API_KEY is not set in freelance-assistant-ai/.env. "
            "Set it, or set LLM_MODE=mock to work without a key.",
        )

    # `models is not None` rather than `models or ...`: an explicitly passed
    # empty list is a caller bug and must surface as one, not be silently
    # replaced by the default chain. Written the lazy way, the "no models
    # configured" guard below was unreachable dead code — _models() can never
    # return empty, because it falls back to DEFAULT_MODELS.
    chain = models if models is not None else _models()
    if not chain:
        raise LLMError(
            ERR_BAD_REQUEST,
            "No models to try. OPENROUTER_MODELS is empty and no model list was "
            "passed to generate_content().",
        )

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        # Optional OpenRouter attribution headers. Harmless, and they make the
        # project identifiable in the account's activity log.
        "HTTP-Referer": env_str("OPENROUTER_SITE_URL", "http://localhost:5173"),
        "X-Title": env_str("OPENROUTER_APP_NAME", "Meridian"),
    }

    attempts: list[dict] = []
    last: LLMError | None = None

    for model in chain:
        started = time.monotonic()
        try:
            response = requests.post(
                f"{_base_url()}/chat/completions",
                headers=headers,
                json={
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system},
                        {"role": "user", "content": user},
                    ],
                    "max_tokens": max_tokens,
                    "temperature": temperature,
                    # Several of the best free models are REASONING models
                    # (Nemotron 3 Ultra among them). Those spend tokens on
                    # internal thinking before writing anything, and the
                    # thinking is counted against max_tokens. On a long task
                    # the budget can run out mid-thought, and the reply comes
                    # back HTTP 200 with an EMPTY `content` field — which is
                    # what broke tailored-resume generation while the shorter
                    # cover letter kept working.
                    #
                    # None of Meridian's tasks need deep reasoning: they are
                    # writing and reformatting jobs, grounded in a resume
                    # that is already in the prompt. So ask for minimal
                    # reasoning and leave the budget for the answer.
                    #
                    # Non-reasoning models ignore this field, so it is safe
                    # to send to every model in the chain.
                    "reasoning": {"effort": env_str("LLM_REASONING_EFFORT", "low")},
                },
                timeout=_timeout(),
            )
        except requests.Timeout:
            elapsed = int((time.monotonic() - started) * 1000)
            attempts.append(
                {"model": model, "ok": False, "status": None, "error": "timeout", "ms": elapsed}
            )
            last = LLMError(
                ERR_UNAVAILABLE,
                f"'{model}' did not respond within {_timeout():.0f}s.",
                attempts,
            )
            continue
        except requests.RequestException as e:
            elapsed = int((time.monotonic() - started) * 1000)
            attempts.append(
                {"model": model, "ok": False, "status": None, "error": str(e)[:200], "ms": elapsed}
            )
            last = LLMError(
                ERR_UNAVAILABLE,
                "Could not reach OpenRouter. Check the internet connection on "
                f"the machine running the AI service. ({e})",
                attempts,
            )
            continue

        elapsed = int((time.monotonic() - started) * 1000)

        if response.status_code != 200:
            kind, try_next, message = _classify(response.status_code, response.text or "")
            attempts.append(
                {
                    "model": model,
                    "ok": False,
                    "status": response.status_code,
                    "error": message,
                    "ms": elapsed,
                }
            )
            err = LLMError(kind, message, attempts)
            if not try_next:
                # Account-wide or our own bug: every other model gives the same
                # answer, so stop here instead of burning the allowance.
                raise err
            last = err
            continue

        # 200, but OpenRouter can still return a body carrying an error, or a
        # choices list that is empty or missing content.
        try:
            payload = response.json()
        except ValueError:
            attempts.append(
                {
                    "model": model,
                    "ok": False,
                    "status": 200,
                    "error": "response was not JSON",
                    "ms": elapsed,
                }
            )
            last = LLMError(ERR_UNAVAILABLE, f"'{model}' returned a non-JSON body.", attempts)
            continue

        if isinstance(payload.get("error"), dict):
            detail = str(payload["error"].get("message", ""))[:300]
            # A 200 carrying an error object is almost always a provider-side
            # problem, so treat it as per-model and move on.
            attempts.append(
                {"model": model, "ok": False, "status": 200, "error": detail, "ms": elapsed}
            )
            last = LLMError(ERR_UNAVAILABLE, f"'{model}' reported: {detail}", attempts)
            continue

        choices = payload.get("choices") or []
        text = ""
        message: dict = {}
        finish_reason = None
        if choices:
            message = choices[0].get("message") or {}
            text = message.get("content") or ""
            finish_reason = choices[0].get("finish_reason")

        if not text.strip():
            # An empty `content` on a 200 is not one failure, it is three, and
            # saying "returned an empty answer" for all of them sent us looking
            # in the wrong place for an hour. Name which one it is.
            #
            # A reasoning model puts its internal thinking in `reasoning` (or
            # `reasoning_content`) and the answer in `content`. Thinking is
            # charged against max_tokens, so a budget that is ample for a short
            # cover letter can be exhausted mid-thought on a longer task,
            # leaving `content` empty and `finish_reason` set to "length".
            reasoning = message.get("reasoning") or message.get("reasoning_content") or ""
            used = (payload.get("usage") or {}).get("completion_tokens")

            if finish_reason == "length":
                detail = (
                    f"'{model}' ran out of its {max_tokens}-token budget before writing an "
                    "answer"
                    + (f" (it spent {used} tokens" if used else "")
                    + (
                        ", most of it on internal reasoning). Lower LLM_REASONING_EFFORT or "
                        "raise the token budget for this task."
                        if reasoning
                        else "). Raise the token budget for this task."
                    )
                )
                error_label = f"truncated before answering (finish_reason=length, {max_tokens} max_tokens)"
            elif reasoning:
                detail = (
                    f"'{model}' returned only internal reasoning and no answer "
                    f"({len(reasoning)} characters of reasoning). This is a reasoning model "
                    "spending its whole budget on thinking; lower LLM_REASONING_EFFORT or raise "
                    "max_tokens."
                )
                error_label = "reasoning only, no content"
            else:
                detail = (
                    f"'{model}' returned an empty answer with no reason given "
                    f"(finish_reason={finish_reason!r})."
                )
                error_label = "empty content"

            attempts.append(
                {
                    "model": model,
                    "ok": False,
                    "status": 200,
                    "error": error_label,
                    "finish_reason": finish_reason,
                    "ms": elapsed,
                }
            )
            last = LLMError(ERR_EMPTY, detail, attempts)
            continue

        attempts.append({"model": model, "ok": True, "status": 200, "ms": elapsed})
        return {
            "text": text.strip(),
            # Prefer the id OpenRouter reports, which names the exact snapshot
            # it routed to and can differ from what we asked for.
            "model_used": payload.get("model") or model,
            "is_mock": False,
            "attempts": attempts,
            "usage": payload.get("usage"),
        }

    # Every model failed. `last` is always set here: the chain was checked to
    # be non-empty above, and every path through the loop either returns or
    # assigns `last`.
    if last is None:  # pragma: no cover - defensive
        raise LLMError(ERR_UNAVAILABLE, "No model produced a result.", attempts)

    if all(a.get("status") == 429 for a in attempts if not a.get("ok")):
        raise LLMError(
            ERR_RATE_LIMIT,
            f"All {len(chain)} models were rate limited. On the free tier every "
            '":free" model shares one account-wide allowance (20/minute, 50/day '
            "until $10 of credits has been purchased, then 1,000/day), so "
            "switching models does not escape the daily cap. Wait, or add credits.",
            attempts,
        )

    tried = ", ".join(a["model"] for a in attempts)
    raise LLMError(
        last.kind,
        f"Every model in the fallback chain failed. Tried: {tried}. Last error: {last.message}",
        attempts,
    )


def check_key() -> dict[str, Any]:
    """
    Read the key's status and remaining free-tier allowance.

    Backs the smoke-test script and the dashboard quota widget: knowing that
    38 of 50 daily requests remain is far more useful than discovering the cap
    mid-demo. Returns {"configured": False} in mock mode or without a key.
    """
    api_key = env_str("OPENROUTER_API_KEY")
    if not api_key:
        return {"configured": False, "mode": _mode(), "models": _models()}

    try:
        response = requests.get(
            f"{_base_url()}/key",
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=20,
        )
    except requests.RequestException as e:
        return {"configured": True, "mode": _mode(), "models": _models(), "error": str(e)[:200]}

    if response.status_code != 200:
        kind, _, message = _classify(response.status_code, response.text or "")
        return {
            "configured": True,
            "mode": _mode(),
            "models": _models(),
            "error_kind": kind,
            "error": message,
        }

    data = (response.json() or {}).get("data") or {}
    return {
        "configured": True,
        "mode": _mode(),
        "models": _models(),
        "label": data.get("label"),
        "usage": data.get("usage"),
        "limit": data.get("limit"),
        "is_free_tier": data.get("is_free_tier"),
        "free_model_daily_requests": data.get("free_model_daily_requests"),
    }
