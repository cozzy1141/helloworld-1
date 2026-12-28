import json, os, subprocess, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        name, args = req["params"]["name"], req["params"].get("arguments", {})
        assert self.headers.get("Authorization") == "Bearer test-token"
        if name == "diehao_list_accounts":
            result = {"accounts": [{"provider_id": "muse", "account_uuid": "u1",
                "alias": "a1", "auth_state": "online", "quota_percent": 10,
                "capabilities": ["text"]}]}
        elif name == "diehao_ask_account":
            assert args["account_uuid"] == "u1"
            result = {"text": "mock-reply"}
        else: raise AssertionError(name)
        body = json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
srv = HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
env = dict(os.environ, DIEHAO_MCP_ENDPOINT=f"http://127.0.0.1:{srv.server_port}/mcp",
           DIEHAO_MCP_TOKEN="test-token", ACCOUNT_NODE_REGISTRY="/tmp/acct-nodes-smoke.json")
for cmd in (["sync"], ["dispatch", "hello"], ["canary", "muse:u1"], ["list"]):
    r = subprocess.run(["python3", "cli.py"] + cmd, env=env, capture_output=True, text=True, timeout=30)
    print(cmd[0], "rc", r.returncode, r.stdout.strip().splitlines()[-1][:80])
    assert r.returncode == 0, r.stderr
print("SMOKE_OK")
