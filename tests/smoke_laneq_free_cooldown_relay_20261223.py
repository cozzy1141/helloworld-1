#!/usr/bin/env python3
"""Real-CLI lane canary smoke: free-quota 429 backoff, relay 5xx -> unknown (no auto retry).

Drives the installed `bridge laneq` binary against a local HTTP fixture.
No production state, no credentials (dummy token only), no payment/card binding.
"""
import json
import os
import subprocess
import threading
import time
import http.server

BASE = os.environ["TMPDIR"]
WORK = os.path.join(BASE, "laneq-smoke")
os.makedirs(WORK, exist_ok=True)
DB = os.path.join(WORK, "lane-queue.db")
LEDGER = os.path.join(WORK, "dispatches.jsonl")
INBOX = os.path.join(WORK, "inbox")
os.makedirs(INBOX, exist_ok=True)
BACKENDS = os.path.join(WORK, "backends.json")

TICKET_A = "canary-free-429"
TICKET_B = "canary-relay-503"
counts = {}
lock = threading.Lock()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj, headers=None):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/v1/health":
            self._send(200, {"ok": True, "active": 0, "max_jobs": 4,
                             "sessions": 0, "max_sessions": 4,
                             "session": True, "exec": True})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n)
        try:
            tid = json.loads(raw).get("dispatch_id", "")
        except Exception:
            tid = ""
        tid = tid or self.headers.get("X-Bridge-Ticket-ID", "")
        with lock:
            counts[tid] = counts.get(tid, 0) + 1
            attempt = counts[tid]
        if tid == TICKET_A:
            if attempt == 1:
                self._send(429, {"error": "free quota exhausted"}, {"Retry-After": "1"})
            else:
                self._send(200, {"external_id": "ext-a"})
        elif tid == TICKET_B:
            self._send(503, {"error": "relay unavailable"})
        else:
            self._send(200, {"external_id": "ext-other"})


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()

with open(BACKENDS, "w") as f:
    json.dump({"health_ttl_s": 30, "backends": [{
        "name": "fixture", "url": f"http://127.0.0.1:{PORT}", "priority": 10,
        "session": True, "exec": True, "max_concurrent": 4}]}, f)

HOME_ISO = os.path.join(WORK, "home")
os.makedirs(HOME_ISO, exist_ok=True)
env = dict(os.environ, LANE_TOKEN="dummy-token", HOME=HOME_ISO)


def run(args, timeout=90):
    p = subprocess.run(["bridge"] + args, env=env, capture_output=True,
                       text=True, timeout=timeout)
    return {"rc": p.returncode, "out": p.stdout.strip(), "err": p.stderr.strip()}


common = ["-db", DB, "-ledger", LEDGER]
for tid in (TICKET_A, TICKET_B):
    r = run(["laneq", "enqueue", "-dispatch-id", tid, "-agent", "pi",
             "-dir", WORK, "-prompt", "canary smoke"] + common)
    print("enqueue", tid, "rc=", r["rc"], file=__import__("sys").stderr)

serve = ["laneq", "serve", "-once", "-json", "-quiet", "-config", BACKENDS,
         "-dispatch-url", f"http://127.0.0.1:{PORT}/dispatch",
         "-dispatch-token-env", "LANE_TOKEN", "-dispatch-timeout", "5s",
         "-grant-lease", "1m", "-dispatched-ttl", "10m",
         "-retry-backoff", "1s", "-max-attempts", "3", "-max-depth", "10",
         "-inbox-root", INBOX] + common


def tick():
    r = run(serve)
    try:
        doc = json.loads(r["out"])
    except Exception:
        doc = {"parse_error": r["out"][:500]}
    return {"rc": r["rc"], "doc": doc, "err": r["err"][:500]}


def listing():
    r = run(["laneq", "list", "-json", "-limit", "0"] + common)
    try:
        return json.loads(r["out"])
    except Exception:
        return {"parse_error": r["out"][:500], "rc": r["rc"]}


t1 = tick()
after1 = listing()
time.sleep(1.5)
t2 = tick()
t3 = tick()
after3 = listing()


def tickets(doc):
    rows = doc.get("tickets") if isinstance(doc, dict) else None
    if rows is None and isinstance(doc, list):
        rows = doc
    return {x.get("dispatch_id"): x for x in (rows or [])}


def pick(x):
    return {k: x.get(k) for k in ("state", "attempts", "backend", "external_id",
                                 "next_attempt_at_ms", "last_error")}


a1, b1 = tickets(after1).get(TICKET_A, {}), tickets(after1).get(TICKET_B, {})
a3, b3 = tickets(after3).get(TICKET_A, {}), tickets(after3).get(TICKET_B, {})
now_ms = int(time.time() * 1000)
result = {
    "requests": counts,
    "tick1": {"rc": t1["rc"], "requeued": t1["doc"].get("requeued"),
              "failed": t1["doc"].get("failed"),
              "dispatched": len(t1["doc"].get("dispatched") or [])},
    "tick2": {"rc": t2["rc"], "requeued": t2["doc"].get("requeued"),
              "failed": t2["doc"].get("failed"),
              "dispatched": len(t2["doc"].get("dispatched") or [])},
    "tick3": {"rc": t3["rc"], "requeued": t3["doc"].get("requeued"),
              "failed": t3["doc"].get("failed"),
              "dispatched": len(t3["doc"].get("dispatched") or [])},
    "after_tick1": {TICKET_A: pick(a1), TICKET_B: pick(b1)},
    "after_tick3": {TICKET_A: pick(a3), TICKET_B: pick(b3)},
    "backoff_observed": (a1.get("next_attempt_at_ms") or 0) > now_ms - 60000 and (a1.get("next_attempt_at_ms") or 0) > (a1.get("updated_at_ms") or 0),
    "assertions": {
        "free_429_requeued_not_failed": a1.get("state") == "queued" and a1.get("attempts") == 1,
        "free_429_backoff_future": (a1.get("next_attempt_at_ms") or 0) > 0,
        "free_retry_succeeded": a3.get("state") == "dispatched" and a3.get("attempts") == 2 and a3.get("external_id") == "ext-a",
        "relay_503_unknown": b3.get("state") == "unknown" and b3.get("attempts") == 1,
        "relay_503_not_retried": counts.get(TICKET_B) == 1,
        "no_duplicate_dispatch": counts.get(TICKET_A) == 2,
    },
}
print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
srv.shutdown()
raise SystemExit(0 if all(result["assertions"].values()) else 1)
