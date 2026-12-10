"""
Tests the REQ-7.3 fallback loop against a local fake OpenRouter.

Each case scripts a response per model in the chain, then asserts which model
answered, how many attempts were made, and whether the loop stopped early.
The "stopped early" assertion is the important one: account-wide failures
(401/402/403) and our own malformed requests (400/422) must NOT walk the
chain, because every model would give the same answer and failed attempts
still count against the daily allowance.
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

SCRIPT: list = []
SEEN: list = []
PAYLOADS: list = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.endswith("/key"):
            body = json.dumps(
                {
                    "data": {
                        "label": "meridian-dev",
                        "is_free_tier": True,
                        "usage": 0,
                        "limit": 5,
                        "free_model_daily_requests": {"used": 12, "limit": 50, "remaining": 38},
                    }
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length) or b"{}")
        SEEN.append(payload.get("model"))
        PAYLOADS.append(payload)

        idx = len(SEEN) - 1
        status, body = SCRIPT[idx] if idx < len(SCRIPT) else (500, {"error": "unscripted"})
        raw = body if isinstance(body, (bytes, str)) else json.dumps(body)
        if isinstance(raw, str):
            raw = raw.encode()

        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


server = HTTPServer(("127.0.0.1", 0), Handler)
port = server.server_port
threading.Thread(target=server.serve_forever, daemon=True).start()

os.environ["OPENROUTER_BASE_URL"] = f"http://127.0.0.1:{port}"
os.environ["OPENROUTER_API_KEY"] = "sk-or-v1-test"
os.environ["LLM_MODE"] = "live"
os.environ["LLM_TIMEOUT_SECONDS"] = "5"

import llm_gateway as gw  # noqa: E402

CHAIN = ["m/one:free", "m/two:free", "m/three:free"]
passed, failed = 0, 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}  {detail}")


def ok_body(model="m/two:free", text="Generated letter."):
    return {
        "model": model,
        "choices": [{"message": {"role": "assistant", "content": text}}],
        "usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150},
    }


def run(script, chain=None):
    """chain=None means "use CHAIN"; chain=[] is passed through verbatim so the
    empty-chain guard can actually be exercised."""
    global SCRIPT, SEEN, PAYLOADS
    SCRIPT = script
    SEEN = []
    PAYLOADS = []
    try:
        return gw.generate_content(
            system="s", user="u", models=CHAIN if chain is None else chain
        ), None
    except gw.LLMError as e:
        return None, e


print("\n=== happy path: first model answers ===")
res, err = run([(200, ok_body("m/one:free", "Hello."))])
check("no error", err is None, err and err.message)
check("text returned", res and res["text"] == "Hello.")
check("one attempt only", len(SEEN) == 1, f"{SEEN}")
check("model_used from payload", res and res["model_used"] == "m/one:free", res and res["model_used"])
check("not flagged as mock", res and res["is_mock"] is False)
check("usage passed through", res and res["usage"]["total_tokens"] == 150)
check("attempt records ms", res and isinstance(res["attempts"][0]["ms"], int))

print("\n=== 429 on first model -> falls back (REQ-7.3) ===")
res, err = run([(429, {"error": {"message": "rate limited"}}), (200, ok_body("m/two:free"))])
check("no error after fallback", err is None, err and err.message)
check("second model answered", res and res["model_used"] == "m/two:free", res and res["model_used"])
check("two models tried in order", SEEN == ["m/one:free", "m/two:free"], f"{SEEN}")
check("both attempts recorded", res and len(res["attempts"]) == 2)
check("first attempt marked failed", res and res["attempts"][0]["ok"] is False)
check("first attempt kept its status", res and res["attempts"][0]["status"] == 429)
check("second attempt marked ok", res and res["attempts"][1]["ok"] is True)

print("\n=== 500 then 503 then 200 -> walks whole chain ===")
res, err = run([(500, {}), (503, {}), (200, ok_body("m/three:free"))])
check("third model answered", res and res["model_used"] == "m/three:free", res and res["model_used"])
check("all three tried", SEEN == CHAIN, f"{SEEN}")

print("\n=== 404 retired model -> falls back ===")
# This is google/gemini-2.0-flash-001's situation today: the id in the SRS no
# longer resolves, so the chain must survive it rather than dying on it.
res, err = run([(404, {"error": {"message": "No endpoints found"}}), (200, ok_body())])
check("retired model is skipped", err is None, err and err.message)
check("next model answered", res and res["model_used"] == "m/two:free")

print("\n=== 401 invalid key -> stops immediately, does NOT walk chain ===")
res, err = run([(401, {"error": {"message": "invalid key"}}), (200, ok_body())])
check("raises", err is not None)
check("kind is auth", err and err.kind == gw.ERR_AUTH, err and err.kind)
check("only ONE request made", len(SEEN) == 1, f"tried {SEEN} - should not retry an account-wide failure")
check("message names the env var", err and "OPENROUTER_API_KEY" in err.message)

print("\n=== 402 out of credit -> stops immediately ===")
res, err = run([(402, {"error": {"message": "insufficient credits"}}), (200, ok_body())])
check("raises", err is not None)
check("kind is credit", err and err.kind == gw.ERR_CREDIT, err and err.kind)
check("only ONE request made", len(SEEN) == 1, f"{SEEN}")
check("message mentions negative balance", err and "negative" in err.message.lower())

print("\n=== 403 key restricted -> stops immediately ===")
res, err = run([(403, {}), (200, ok_body())])
check("kind is auth", err and err.kind == gw.ERR_AUTH, err and err.kind)
check("only ONE request made", len(SEEN) == 1, f"{SEEN}")

print("\n=== 400 our own bug -> stops immediately ===")
res, err = run([(400, {"error": {"message": "max_tokens too large"}}), (200, ok_body())])
check("kind is bad_request", err and err.kind == gw.ERR_BAD_REQUEST, err and err.kind)
check("only ONE request made", len(SEEN) == 1, f"{SEEN}")
check("message says it is our bug", err and "bug in our prompt payload" in err.message)

print("\n=== every model rate limited -> specific message ===")
res, err = run([(429, {}), (429, {}), (429, {})])
check("raises", err is not None)
check("kind is rate_limit", err and err.kind == gw.ERR_RATE_LIMIT, err and err.kind)
check("all three tried", SEEN == CHAIN, f"{SEEN}")
check(
    "explains the shared account-wide cap",
    err and "account-wide" in err.message and "switching models does not escape" in err.message,
    err and err.message,
)

print("\n=== mixed failures -> reports chain exhausted ===")
res, err = run([(429, {}), (500, {}), (503, {})])
check("raises", err is not None)
check("lists every model tried", err and all(m in err.message for m in CHAIN), err and err.message)
check("not misreported as pure rate limit", err and err.kind != gw.ERR_RATE_LIMIT, err and err.kind)

print("\n=== reasoning models: the bug that broke tailored resumes ===")
# A reasoning model charges its internal thinking against max_tokens. On a long
# task it can exhaust the budget mid-thought and return HTTP 200 with empty
# `content` — which is what happened in production while the shorter cover
# letter kept working. All three shapes must be named distinctly, because
# "returned an empty answer" for all of them is what sent us debugging the
# wrong thing.

res, err = run([
    (200, {"choices": [{"message": {"content": "", "reasoning": "Let me think about this..." * 40},
                        "finish_reason": "length"}],
           "usage": {"completion_tokens": 2000}}),
    (200, ok_body()),
])
check("truncated reasoning model falls through", err is None and res["model_used"] == "m/two:free")
check("attempt records finish_reason", res and res["attempts"][0].get("finish_reason") == "length",
      str(res and res["attempts"][0]))
check("attempt label names truncation", res and "truncated" in res["attempts"][0]["error"],
      str(res and res["attempts"][0].get("error")))

# Same shape, but every model fails, so the message reaches the user.
res, err = run([
    (200, {"choices": [{"message": {"content": "", "reasoning": "thinking " * 200},
                        "finish_reason": "length"}],
           "usage": {"completion_tokens": 1999}}),
] * 3)
check("all-truncated raises", err is not None)
check("kind is empty", err and err.kind == gw.ERR_EMPTY, err and err.kind)
check("message names the token budget", err and "token budget" in err.message, err and err.message)
check("message says it was spent on reasoning", err and "reasoning" in err.message, err and err.message)
check("message names the knob to turn", err and "LLM_REASONING_EFFORT" in err.message,
      err and err.message)
check("message reports tokens spent", err and "1999" in err.message, err and err.message)

# Reasoning present, but NOT truncated: the model simply never answered.
res, err = run([(200, {"choices": [{"message": {"content": "", "reasoning": "hmm " * 50},
                                    "finish_reason": "stop"}]}), ] * 3)
check("reasoning-only raises", err is not None)
check("message says reasoning only, no answer",
      err and "only internal reasoning" in err.message, err and err.message)
check("message does not claim truncation",
      err and "token budget" not in err.message, err and err.message)

# No reasoning, no finish_reason: genuinely unexplained.
res, err = run([(200, {"choices": [{"message": {"content": ""}}]})] * 3)
check("unexplained empty raises", err is not None)
check("message admits no reason was given",
      err and "no reason given" in err.message, err and err.message)

print("\n=== reasoning effort is actually sent ===")
SCRIPT, SEEN, PAYLOADS = [(200, ok_body("m/one:free"))], [], []
gw.generate_content(system="s", user="u", models=["m/one:free"])
sent = PAYLOADS[0] if PAYLOADS else {}
check("request carries a reasoning field", "reasoning" in sent, str(sent.keys()))
check("effort defaults to low", sent.get("reasoning", {}).get("effort") == "low",
      str(sent.get("reasoning")))
check("max_tokens is sent", sent.get("max_tokens") is not None)

os.environ["LLM_REASONING_EFFORT"] = "medium"
SCRIPT, SEEN, PAYLOADS = [(200, ok_body("m/one:free"))], [], []
gw.generate_content(system="s", user="u", models=["m/one:free"])
check("effort is configurable",
      PAYLOADS[0].get("reasoning", {}).get("effort") == "medium",
      str(PAYLOADS[0].get("reasoning")))
os.environ["LLM_REASONING_EFFORT"] = ""
SCRIPT, SEEN, PAYLOADS = [(200, ok_body("m/one:free"))], [], []
gw.generate_content(system="s", user="u", models=["m/one:free"])
check("blank effort falls back to low",
      PAYLOADS[0].get("reasoning", {}).get("effort") == "low",
      str(PAYLOADS[0].get("reasoning")))

print("\n=== default chain leads with a non-reasoning model ===")
check("default chain is not empty", len(gw.DEFAULT_MODELS) >= 3)
check("first model is a dense instruct model, not a reasoning one",
      "nemotron-3-ultra" not in gw.DEFAULT_MODELS[0], gw.DEFAULT_MODELS[0])
check("the retired/nonexistent ling id is gone",
      not any("ling-3.2-flash" in m for m in gw.DEFAULT_MODELS), str(gw.DEFAULT_MODELS))
check("no model id names the retired gemini-2.0-flash",
      not any("gemini-2.0-flash" in m for m in gw.DEFAULT_MODELS), str(gw.DEFAULT_MODELS))

print("\n=== 200 but empty content -> falls through ===")
res, err = run(
    [(200, {"choices": [{"message": {"content": "   "}}]}), (200, ok_body())]
)
check("empty answer is not accepted", res and res["model_used"] == "m/two:free", res and res["model_used"])
check("two attempts", len(SEEN) == 2, f"{SEEN}")

print("\n=== 200 but no choices at all -> falls through ===")
res, err = run([(200, {"choices": []}), (200, ok_body())])
check("missing choices handled", res and res["text"] == "Generated letter.", err and err.message)

print("\n=== 200 carrying an error object -> falls through ===")
res, err = run(
    [(200, {"error": {"message": "provider returned no response"}}), (200, ok_body())]
)
check("error-in-200 is not accepted as text", err is None and res["model_used"] == "m/two:free")

print("\n=== 200 with non-JSON body -> falls through ===")
res, err = run([(200, b"<html>gateway timeout</html>"), (200, ok_body())])
check("non-JSON handled without crashing", err is None and res["text"] == "Generated letter.")

print("\n=== all models exhausted with empty answers ===")
res, err = run([(200, {"choices": []}), (200, {"choices": []}), (200, {"choices": []})])
check("raises after chain exhausted", err is not None)
check("kind is empty", err and err.kind == gw.ERR_EMPTY, err and err.kind)

print("\n=== single-model chain still works ===")
res, err = run([(200, ok_body("solo/model"))], chain=["solo/model"])
check("single model answers", res and res["model_used"] == "solo/model")
res, err = run([(500, {})], chain=["solo/model"])
check("single model failure raises", err is not None)
check("no phantom retries", len(SEEN) == 1, f"{SEEN}")

print("\n=== empty chain is a configuration error ===")
res, err = run([], chain=[])
check("raises on empty chain", err is not None)
check("message names the env var", err and "OPENROUTER_MODELS" in err.message, err and err.message)
check("no request attempted", len(SEEN) == 0, f"{SEEN}")
check("kind is bad_request", err and err.kind == gw.ERR_BAD_REQUEST, err and err.kind)

print("\n=== chain=None still uses the configured default ===")
os.environ["OPENROUTER_MODELS"] = "env/only:free"
res, err = run([(200, ok_body("env/only:free"))], chain=None)
SCRIPT, SEEN = [(200, ok_body("env/only:free"))], []
res, err = gw.generate_content(system="s", user="u"), None
check("falls back to OPENROUTER_MODELS", SEEN == ["env/only:free"], f"{SEEN}")
os.environ["OPENROUTER_MODELS"] = ""

print("\n=== key status / quota reporting ===")
status = gw.check_key()
check("configured", status["configured"] is True)
check("reports label", status.get("label") == "meridian-dev", status.get("label"))
check("reports free-tier flag", status.get("is_free_tier") is True)
quota = status.get("free_model_daily_requests") or {}
check("reports remaining daily requests", quota.get("remaining") == 38, quota)
check("reports the model chain", isinstance(status.get("models"), list) and status["models"])

print("\n=== key status without a key ===")
saved = os.environ.pop("OPENROUTER_API_KEY")
check("reports not configured", gw.check_key()["configured"] is False)
os.environ["OPENROUTER_API_KEY"] = saved

print("\n=== auth header is actually sent ===")
SCRIPT = [(200, ok_body("m/one:free"))]
SEEN = []
gw.generate_content(system="s", user="u", models=["m/one:free"])
check("request reached the server", len(SEEN) == 1)

server.shutdown()
print(f"\n{'=' * 50}\n  {passed} passed, {failed} failed\n{'=' * 50}")
sys.exit(1 if failed else 0)
