#!/usr/bin/env python3
"""Foresight 远程 MCP 执行端单元：manifest / profile / 降级 / stdio 代理。

全部离线：不登录 Foresight、不请求真实 MCP、不读写任何凭据。真机授权后的
``tools/list`` 与回测调用步骤见 ``docs/foresight-mcp-executor-20261214.md``。
"""

from __future__ import annotations

import json
import stat
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_loader as ex  # noqa: E402
import foresight_mcp_proxy as proxy  # noqa: E402

CONFIG_PATH = ROOT / "executor.yaml"
MANIFEST_ROOT = ROOT / "harness" / "executor" / "manifests"
FORESIGHT_MANIFEST = MANIFEST_ROOT / "mcp" / "foresight" / "server.json"
UNIT_NAME = "trading.foresight/mcp"


def _loader() -> ex.ExecutorLoader:
    text = CONFIG_PATH.read_text(encoding="utf-8")
    manifests = ex.collect_manifest_files(
        text, config_dir=ROOT, manifest_root=MANIFEST_ROOT
    )
    return ex.ExecutorLoader(text, config_dir=ROOT, manifests=manifests)


def _bootstrap_ns(state_dir: Path) -> dict:
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "offline-probe-no-token")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "foresight_phase6_probe"}
    exec(compile(script, "<foresight-phase6-probe>", "exec"), ns)  # noqa: S102
    ns["EXECUTOR_STATE_DIR"] = str(state_dir)
    return ns


# ── 1. manifest：远程 OAuth 形态、显式 opt-in、非 fatal ─────────────────────


def test_foresight_manifest_is_remote_oauth_and_optional():
    raw = json.loads(FORESIGHT_MANIFEST.read_text(encoding="utf-8"))
    checked = ex.load_mcp_server_manifest(raw, source="mcp/foresight/server.json")
    assert checked["name"] == UNIT_NAME
    assert checked["installer"] == "mcp"
    assert checked["packages"] == []
    assert checked["remotes"] == [
        {"type": "streamable-http", "url": "https://foresight.trading/mcp"}
    ]
    assert checked["enabled"] is False
    assert checked["enabled_when"] == "explicit"
    assert checked["bootstrap_fatal"] is False
    assert checked["auth"]["holder"] == "control-plane-broker"
    assert checked["auth"]["lease_form"] == "capability"
    assert checked["auth"]["pkce"] == "S256"
    assert checked["proxy"]["script"] == "foresight_mcp_proxy.py"


def test_foresight_profile_selects_unit_without_changing_default():
    cfg = _loader()
    default_names = [u["name"] for u in cfg.resolve(cfg.select())]
    assert default_names == ["pi", "pi-acp-pkg"]

    units = {u["name"]: u for u in cfg.resolve(cfg.select("foresight"))}
    assert UNIT_NAME in units
    unit = units[UNIT_NAME]
    assert unit["kind"] == "mcp" and unit["section"] == "mcp"
    assert unit["explicit_optin"] is True
    assert unit["bootstrap_fatal"] is False
    # 控制面配置引用它时必须能收集到清单（租约上没有仓库 checkout）。
    bundle = ex.collect_manifest_files(
        CONFIG_PATH.read_text(encoding="utf-8"),
        config_dir=ROOT,
        manifest_root=MANIFEST_ROOT,
    )
    assert "mcp/foresight/server.json" in bundle["files"]


# ── 2. 装载：写无凭据注册 + 落 stdio 代理；失败只降级本单元 ─────────────────


def test_install_writes_credential_free_remote_registration(tmp_path: Path):
    ns = _bootstrap_ns(tmp_path / ".executor")
    cfg = _loader()
    units = {u["name"]: u for u in cfg.resolve(cfg.select("foresight"))}
    status = ns["install_mcp_unit"](units[UNIT_NAME], {})
    assert status == "configured:0.1.0"

    reg_path = tmp_path / ".executor" / "mcp" / (UNIT_NAME.replace("/", "_") + ".json")
    reg = json.loads(reg_path.read_text(encoding="utf-8"))
    assert reg["transport"] == "remote"
    assert reg["remotes"][0]["url"] == "https://foresight.trading/mcp"
    assert reg["auth_mode"] == "broker-capability"
    assert reg["auth"]["holder"] == "control-plane-broker"
    assert reg["stdio_proxy"]["transport"] == "stdio"
    assert reg["stdio_proxy"]["env_names"] == [
        "FORESIGHT_MCP_BROKER_URL",
        "FORESIGHT_MCP_CAPABILITY",
    ]
    proxy_path = Path(reg["stdio_proxy"]["path"])
    assert proxy_path.is_file()
    assert proxy_path.read_text(encoding="utf-8").startswith("#!/usr/bin/env python3")
    assert stat.S_IMODE(proxy_path.stat().st_mode) == 0o700
    # 注册文件里不能出现凭据取值/请求头（代理源码本身只含拼装逻辑）。
    text = reg_path.read_text(encoding="utf-8")
    assert "Bearer " not in text
    assert "cba_" not in text


def test_missing_proxy_source_degrades_registration_not_bootstrap(tmp_path: Path):
    ns = _bootstrap_ns(tmp_path / ".executor")
    ns["MCP_PROXY_SOURCES"] = {}
    units = {u["name"]: u for u in _loader().resolve(_loader().select("foresight"))}
    assert ns["install_mcp_unit"](units[UNIT_NAME], {}) == "configured:0.1.0"
    reg = json.loads(
        (tmp_path / ".executor" / "mcp" / (UNIT_NAME.replace("/", "_") + ".json")).read_text()
    )
    assert reg["stdio_proxy"]["error"] == "proxy-source-missing"


def test_unit_failure_is_not_fatal_and_other_units_continue(tmp_path: Path):
    cfg = _loader()
    result = cfg.install(
        "foresight",
        installers={
            "npm": lambda _u, _f: "cached:1.8.0",
            "artifact": lambda _u, _f: "cache-hit",
            "mcp": lambda _u, _f: "unavailable:oauth-not-authorized",
        },
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lambda _: None,
    )
    rows = {r["name"]: r for r in result["units"]}
    assert rows[UNIT_NAME]["status"] == "failed"
    assert rows["pi"]["status"] == "cached"
    assert rows["pi-acp-pkg"]["status"] == "ok"
    assert result["fatal"] == []  # 可选单元：未授权只降级，不拖垮 bootstrap


def test_bootstrap_embeds_manifest_and_proxy_source(tmp_path: Path):
    import executor_lease as el

    cfg = el.LeaseConfig(executor_profile="foresight")
    code = el.build_bootstrap(cfg, "offline-probe-no-token")
    assert UNIT_NAME in code
    assert "foresight_mcp_proxy.py" in code
    assert "FORESIGHT_MCP_CAPABILITY" in code


# ── 3. 代理：stdio↔HTTP、capability 不进日志、SSE/JSON 都能解析 ──────────────


class _FakeMCP(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    seen: list[dict] = []

    def log_message(self, *_args):  # noqa: A003 - 静默测试服务器
        return

    def _json(self, status: int, payload: dict, *, sse: bool = False, sid: str = ""):
        body = json.dumps(payload).encode()
        if sse:
            body = b"event: message\ndata: " + body + b"\n\n"
            ctype = "text/event-stream"
        else:
            ctype = "application/json"
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if sid:
            self.send_header("Mcp-Session-Id", sid)
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length) or b"{}")
        _FakeMCP.seen.append(
            {
                "auth": self.headers.get("Authorization", ""),
                "session": self.headers.get("Mcp-Session-Id", ""),
                "protocol": self.headers.get("MCP-Protocol-Version", ""),
                "method": payload.get("method"),
            }
        )
        if not self.headers.get("Authorization", "").startswith("Bearer "):
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "25")
            self.end_headers()
            self.wfile.write(b'{"error": "invalid_token"}')
            return
        method = payload.get("method")
        if method == "initialize":
            self._json(
                200,
                {
                    "jsonrpc": "2.0",
                    "id": payload.get("id"),
                    "result": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "foresight-fake", "version": "0"},
                    },
                },
                sid="sess-1",
            )
        elif method == "notifications/initialized":
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif method == "tools/list":
            assert self.headers.get("Mcp-Session-Id") == "sess-1"
            self._json(
                200,
                {
                    "jsonrpc": "2.0",
                    "id": payload.get("id"),
                    "result": {
                        "tools": [
                            {
                                "name": "run_backtest",
                                "description": "run a backtest",
                                "annotations": {"readOnlyHint": False},
                                "inputSchema": {"type": "object"},
                            },
                            {
                                "name": "read_statistics",
                                "description": "read results",
                                "annotations": {"readOnlyHint": True},
                                "inputSchema": {"type": "object"},
                            },
                        ]
                    },
                },
                sse=True,
            )
        elif method == "tools/call":
            self._json(
                200,
                {
                    "jsonrpc": "2.0",
                    "id": payload.get("id"),
                    "result": {
                        "content": [{"type": "text", "text": "ok"}],
                        "structuredContent": {"trades": 121, "profit_factor": 1.87},
                    },
                },
            )
        else:
            self._json(404, {"jsonrpc": "2.0", "id": payload.get("id"), "error": {"code": -32601}})


def _server():
    _FakeMCP.seen = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _FakeMCP)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/mcp"


def test_probe_lists_tools_through_broker_capability(monkeypatch, capsys):
    httpd, url = _server()
    try:
        monkeypatch.setenv("FORESIGHT_MCP_BROKER_URL", url)
        monkeypatch.setenv("FORESIGHT_MCP_CAPABILITY", "cap-xyz")
        monkeypatch.delenv("FORESIGHT_ACCESS_TOKEN", raising=False)
        assert proxy.main(["--probe"]) == 0
        out = json.loads(capsys.readouterr().out)
        assert out["ok"] is True
        assert out["auth_mode"] == "broker-capability"
        assert out["tool_count"] == 2
        assert {t["name"] for t in out["tools"]} == {"run_backtest", "read_statistics"}
        assert any(t["read_only"] for t in out["tools"])
        assert "cap-xyz" not in json.dumps(out)
        auths = {row["auth"] for row in _FakeMCP.seen}
        assert auths == {"Bearer cap-xyz"}
        assert any(row["session"] == "sess-1" for row in _FakeMCP.seen)
    finally:
        httpd.shutdown()


def test_call_tool_returns_structured_content(monkeypatch, capsys):
    httpd, url = _server()
    try:
        monkeypatch.setenv("FORESIGHT_MCP_URL", url)
        monkeypatch.setenv("FORESIGHT_ACCESS_TOKEN", "access-abc")
        monkeypatch.delenv("FORESIGHT_MCP_BROKER_URL", raising=False)
        monkeypatch.delenv("FORESIGHT_MCP_CAPABILITY", raising=False)
        assert proxy.main(["--call", "read_statistics", "--args", '{"run": "V4B5nKIx"}']) == 0
        out = json.loads(capsys.readouterr().out)
        assert out["ok"] is True
        assert out["response"]["result"]["structuredContent"]["trades"] == 121
        assert "access-abc" not in json.dumps(out)
    finally:
        httpd.shutdown()


def test_probe_without_credentials_fails_closed(monkeypatch, capsys):
    monkeypatch.delenv("FORESIGHT_MCP_CAPABILITY", raising=False)
    monkeypatch.delenv("FORESIGHT_ACCESS_TOKEN", raising=False)
    assert proxy.main(["--probe"]) == 3
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False
    assert "FORESIGHT_MCP_CAPABILITY" in out["error"]


def test_stdio_proxy_forwards_and_keeps_notifications_silent(monkeypatch, capsys):
    httpd, url = _server()
    try:
        monkeypatch.setenv("FORESIGHT_MCP_BROKER_URL", url)
        monkeypatch.setenv("FORESIGHT_MCP_CAPABILITY", "cap-stdio")
        monkeypatch.delenv("FORESIGHT_ACCESS_TOKEN", raising=False)
        messages = "\n".join(
            [
                json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
                json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                            "params": {"name": "read_statistics", "arguments": {}}}),
            ]
        ) + "\n"
        out = StringIO()
        old_stdin = sys.stdin
        try:
            sys.stdin = StringIO(messages)
            assert proxy.serve_stdio(out=out) == 0
        finally:
            sys.stdin = old_stdin
        lines = [json.loads(line) for line in out.getvalue().splitlines()]
        assert [line["id"] for line in lines] == [1, 2]
        assert lines[1]["result"]["structuredContent"]["profit_factor"] == 1.87
        tool_call = next(row for row in _FakeMCP.seen if row["method"] == "tools/call")
        assert tool_call["protocol"] == "2025-06-18"
    finally:
        httpd.shutdown()
