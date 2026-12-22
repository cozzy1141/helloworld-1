#!/usr/bin/env python3
"""Real-CLI smoke for the unicom lane-canary gate slice (backend candidate set).

Runs the bridge scheduler CLI built from source and the unicom canary
preflight script copied from the bridge checkout. It starts real loopback
stub health servers, writes fixture config files under --work-dir, and never
touches production config or the shared checkout.

Scenario A (candidate identity): one resident backend named unicom-win must
appear exactly once; pins agent/unicom/unicom-win must all resolve to it;
pin colab must be rejected.

Scenario B (preflight alias-duplicate gap): backends.json containing both
`unicom` and `unicom-win` (same canonical identity) is accepted by
preflight-backends.mjs, while `bridge sched why -pin unicom` lists two
candidates. Exit 0 means the documented expectations were reproduced.

Usage:
  python3 smoke_canary_slice.py --bridge-bin /tmp/.../bridge-smoke \
      --canary-dir /tmp/.../ref-bridge/deploy/canary/unicom-canary \
      --work-dir /tmp/unicom-r3-30d35d0a/smoke
"""
import argparse
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HEALTH = {
    "ok": True, "active": 0, "max_jobs": 4, "sessions": 0, "max_sessions": 4,
    "session": True, "exec": True, "mem_total_mb": 8192, "mem_max_mb": 8192,
    "mem_working_mb": 128, "mem_avail_mb": 6000, "load1": 0.1, "cpu": 4,
}


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps(HEALTH).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def serve():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Health)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def run(cmd, timeout=60):
    p = subprocess.run([str(c) for c in cmd], text=True, capture_output=True,
                       timeout=timeout, env={**os.environ, "HOME": str(WORK / "home")})
    return p


def show(p):
    for line in (p.stdout + p.stderr).splitlines():
        print("  " + line)
    print(f"  RC={p.returncode}")


def main():
    global WORK
    ap = argparse.ArgumentParser()
    ap.add_argument("--bridge-bin", required=True)
    ap.add_argument("--canary-dir", required=True)
    ap.add_argument("--work-dir", required=True)
    a = ap.parse_args()
    WORK = Path(a.work_dir).resolve()
    WORK.mkdir(parents=True, exist_ok=True)
    (WORK / "home").mkdir(exist_ok=True)
    bridge = Path(a.bridge_bin).resolve()
    canary = Path(a.canary_dir).resolve()
    failures = []

    def check(name, cond, detail=""):
        print(f"ASSERT-{'OK' if cond else 'FAIL'} {name}{(' ' + detail) if detail else ''}")
        if not cond:
            failures.append(name)

    # ---- Scenario A: one resident backend, alias pins converge. ----
    print("== A: backend candidate identity ==")
    h1 = serve()
    cfg_a = WORK / "backends-unicom.json"
    cfg_a.write_text(json.dumps({"health_ttl_s": 30, "backends": [{
        "name": "unicom-win", "url": f"http://127.0.0.1:{h1.server_address[1]}",
        "kind": "resident", "priority": 200, "session": True, "exec": True,
        "max_concurrent": 4}]}, indent=2) + "\n")
    for pin, want_reason in (("agent", "pin:unicom-win"), ("unicom", "pin:unicom-win"),
                            ("unicom-win", "pin:unicom-win")):
        print(f"$ bridge sched why sid:smoke -config backends-unicom.json -agent pi -pin {pin}")
        p = run([bridge, "sched", "why", "sid:smoke", "-config", cfg_a,
                 "-agent", "pi", "-pin", pin, "-cwd", WORK])
        show(p)
        lines = [l for l in p.stdout.splitlines() if l.startswith("backend ")]
        check(f"A pin={pin} rc=0", p.returncode == 0)
        check(f"A pin={pin} exactly-one-candidate", len(lines) == 1, f"n={len(lines)}")
        check(f"A pin={pin} resolves-unicom-win", f"reason:     {want_reason}" in p.stdout)
    print("$ bridge sched why sid:smoke -config backends-unicom.json -agent pi -pin colab")
    p = run([bridge, "sched", "why", "sid:smoke", "-config", cfg_a,
             "-agent", "pi", "-pin", "colab", "-cwd", WORK])
    show(p)
    check("A control pin=colab rejected", "would be:   fail / colab" in p.stdout)
    h1.shutdown()

    # ---- Scenario B: duplicate alias passes preflight but yields 2 candidates. ----
    print("== B: preflight alias-duplicate gap ==")
    h2, h3 = serve(), serve()
    tok = WORK / "unicom.token"
    tok.write_text("fixture-token-not-real\n")
    os.chmod(tok, 0o600)
    sched = WORK / "sched-clean.json"
    sched.write_text(json.dumps({"routing": {"order": ["pi-remote"]}}, indent=2) + "\n")

    def entry(name, port):
        return {"name": name, "url": f"http://127.0.0.1:{port}", "kind": "resident",
                "priority": 200, "session": True, "exec": True, "max_concurrent": 4,
                "token_file": str(tok),
                "allowed_roots": ["C:\\work", "C:\\Windows\\Temp"]}

    cfg_b = WORK / "backends-alias-dup.json"
    cfg_b.write_text(json.dumps({"health_ttl_s": 30, "backends": [
        entry("unicom", h2.server_address[1]),
        entry("unicom-win", h3.server_address[1])]}, indent=2) + "\n")
    print("$ node preflight-backends.mjs --backends backends-alias-dup.json "
          "--sched sched-clean.json --token-file unicom.token --expected-token-ref unicom.token --fixture")
    p = run(["node", canary / "preflight-backends.mjs", "--backends", cfg_b,
             "--sched", sched, "--token-file", tok, "--expected-token-ref", tok,
             "--fixture"])
    show(p)
    check("B preflight accepts duplicate aliases (gap reproduced)",
          p.returncode == 0 and "PREFLIGHT-OK" in p.stdout)
    print("$ bridge sched why sid:aliasdup -config backends-alias-dup.json -agent pi -pin unicom")
    p = run([bridge, "sched", "why", "sid:aliasdup", "-config", cfg_b,
             "-agent", "pi", "-pin", "unicom", "-cwd", WORK])
    show(p)
    lines = [l for l in p.stdout.splitlines() if l.startswith("backend ")]
    check("B scheduler lists both aliases", p.returncode == 0 and len(lines) == 2,
          f"n={len(lines)}")
    h2.shutdown()
    h3.shutdown()

    print(f"SMOKE-SUMMARY failures={len(failures)}")
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
