"""
A fake OpenRouter, so the end-to-end path can be tested without a real key.

The AI service points OPENROUTER_BASE_URL here. Tests drive it through
POST /__control to script the next response per model attempt, which lets the
whole stack (browser -> Node -> Python -> "OpenRouter") be exercised for each
REQ-7.6 failure class without spending a single real request.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STATE = {"script": [], "seen": [], "prompts": [], "default_text": "Dear Hiring Manager,\n\nI am writing about the Backend Developer role. My experience building REST endpoints in Express and working with PostgreSQL maps directly onto what you describe.\n\nIn previous work I designed and shipped API layers end to end, and I am comfortable owning a service from schema to deployment.\n\nI am available to start on [YEARS] notice and would welcome a conversation.\n\nSincerely,\n[YOUR NAME]"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _raw(self, status, body: bytes):
        self.send_response(status)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.endswith("/key"):
            return self._json(
                200,
                {
                    "data": {
                        "label": "meridian-dev (fake)",
                        "is_free_tier": True,
                        "usage": 0.0,
                        "limit": None,
                        "free_model_daily_requests": {"used": 7, "limit": 50, "remaining": 43},
                    }
                },
            )
        if self.path == "/__seen":
            return self._json(200, {"seen": STATE["seen"]})
        if self.path == "/__prompts":
            # The exact messages the AI service sent. Lets a test assert that
            # a prompt actually carried the user's own data from the database
            # — which is the whole of REQ-14.2 and cannot be checked by
            # looking at the model's reply, since a model can produce a
            # plausible answer from nothing at all.
            return self._json(200, {"prompts": STATE["prompts"]})
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"

        if self.path == "/__control":
            cfg = json.loads(raw or b"{}")
            STATE["script"] = cfg.get("script", [])
            STATE["seen"] = []
            STATE["prompts"] = []
            if "default_text" in cfg:
                STATE["default_text"] = cfg["default_text"]
            return self._json(200, {"ok": True, "scripted": len(STATE["script"])})

        if not self.path.endswith("/chat/completions"):
            return self._json(404, {"error": "not found"})

        payload = json.loads(raw or b"{}")
        model = payload.get("model")
        STATE["seen"].append(model)
        STATE["prompts"].append(
            {
                "model": model,
                "messages": payload.get("messages", []),
                "max_tokens": payload.get("max_tokens"),
                "temperature": payload.get("temperature"),
            }
        )

        idx = len(STATE["seen"]) - 1
        step = STATE["script"][idx] if idx < len(STATE["script"]) else {"status": 200}
        status = step.get("status", 200)

        if "raw" in step:
            return self._raw(status, step["raw"].encode())

        if status != 200:
            return self._json(status, step.get("body", {"error": {"message": f"fake {status}"}}))

        if "body" in step:
            return self._json(200, step["body"])

        text = step.get("text", STATE["default_text"])
        return self._json(
            200,
            {
                "id": "gen-fake",
                "model": model,
                "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 820, "completion_tokens": 190, "total_tokens": 1010},
            },
        )


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8899
    print(f"fake openrouter on {port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
