#!/usr/bin/env python3
"""真启动 smoke：8101 loopback relay + routing_shadow CLI 真调用。

不是 unit：真的绑定 127.0.0.1:8101、真的发 HTTP GET、真的落 decision log 与
shadow 切流出口，再读回 JSONL/JSON 校验。relay 只是本机 loopback stub，
自报的 os=windows 不代表真有 Windows unicom 主机。
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import routing_shadow as rs  # noqa: E402

PORT = 8101


class Relay(BaseHTTPRequestHandler):
    payload: dict = {}

    def do_GET(self):  # noqa: N802
        body = json.dumps(self.payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def main() -> int:
    host = rs.measure_local()
    Relay.payload = {
        "os": "windows",
        "ok": True,
        "cpu_cores": host["cpu_cores"],
        "mem_total_mb": host["mem_total_mb"],
        "mem_avail_mb": host["mem_avail_mb"],
        "mem_budget_mb": host["mem_budget_mb"],
        "load1": host["load1"],
        "uptime_s": host["uptime_s"],
        "max_sessions": 4,
        "sessions": 1,
        "spawn_success": 0.8,
        "lease_remaining_s": 7200,
    }
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Relay)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    tmp = Path(tempfile.mkdtemp(prefix="unicomshadow-smoke-"))
    candidates = tmp / "candidates.json"
    log = tmp / "routing-shadow.jsonl"
    out = tmp / "routing-cutover-shadow.json"
    candidates.write_text(
        json.dumps(
            [
                {"name": "local", "kind": "local", "adapter_fits": True},
                {
                    "name": "unicom-relay-8101",
                    "kind": "resident",
                    "url": f"http://127.0.0.1:{PORT}/v1/health",
                    "priority": 200,
                    "order": 0,
                    "wanted": True,
                    "adapter_fits": True,
                },
            ]
        )
    )
    try:
        proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "harness" / "routing_shadow.py"),
                "--candidates",
                str(candidates),
                "--decision-log",
                str(log),
                "--shadow-out",
                str(out),
                "--trace",
                "SMOKE-ROUTING-SHADOW-8101",
                "--timeout-s",
                "2",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        print("$ python3 harness/routing_shadow.py --candidates ... --decision-log ... --shadow-out ...")
        print(proc.stdout.strip())
        if proc.returncode != 0:
            print(proc.stderr.strip(), file=sys.stderr)
            return proc.returncode
        rows = [json.loads(line) for line in log.read_text().splitlines()]
        doc = json.loads(out.read_text())
        assert len(rows) == 2, rows
        assert doc["mode"] == "shadow" and doc["applied"] is False
        assert doc["selected"] == doc["ranked"][0]["candidate"]
        relay = next(r for r in rows if r["candidate"] == "unicom-relay-8101")
        assert relay["health"]["status"] == "online", relay
        assert relay["inputs"]["cpu_cores"] > 0
        assert relay["inputs"]["mem_avail_mb"] > 0
        assert relay["inputs"]["os"] == "windows"
        print(
            f"SMOKE rows={len(rows)} selected={doc['selected']} applied={doc['applied']} "
            f"relay_health={relay['health']['status']} relay_cpu={relay['inputs']['cpu_cores']} "
            f"relay_mem_avail={relay['inputs']['mem_avail_mb']}MB"
        )
        print("SMOKE-ROUTING-SHADOW-PASS")
        return 0
    finally:
        srv.shutdown()
        srv.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
