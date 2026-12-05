#!/usr/bin/env python3
"""线上 MCP 白名单验证（生产面，只读 + 一次 initialize/tools/list 探测）。

用途：CI 部署后 / 人工复验「MCP 白名单登记是否真的在生产面生效」。
判据（三条，任一不过即退出码 1）：
  1. GET  /api/mcp/_servers      —— 同源请求见 serverCount = 2，含 deepwiki/context7，
                                    origin 非 default（KV 生效时为 "kv"）
  2. POST /api/mcp/deepwiki      —— initialize 200 + serverInfo，tools/list 200 + 非空 tools
     POST /api/mcp/context7      —— 同上（上游偶发抖动时按重试口径容忍，连续失败才算红）
  3. GET  /                      —— 首页 200 且渲染骨架在位（冒烟）

设计口径：
- 只读：不写生产数据（不 send D1 log 之外的副作用；网关自身的 best-effort 日志属既有行为）
- 上游（deepwiki/context7）是外部依赖，故每项检查 3 次重试；本地网关自身面（_servers、首页）同样重试
- 不猜 MCP 会话形态：响应可能是 application/json 也可能是 text/event-stream，统一按 SSE 宽松解析
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://agent.stickland.top").rstrip("/")
ATTEMPTS = 3
RETRY_SLEEP = 5.0
TIMEOUT = 30.0
UA = "oa-mcp-verify/1.0 (+ci)"
RPC_HEADERS = {
    "content-type": "application/json",
    "accept": "application/json, text/event-stream",
    "user-agent": UA,
}

failures: list[str] = []
notes: list[str] = []


def request(method: str, url: str, body: dict | None = None, headers: dict | None = None):
    data = json.dumps(body).encode() if body is not None else None
    hdrs = {"user-agent": UA}
    hdrs.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return resp.status, dict(resp.headers), resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), e.read().decode("utf-8", "replace")


def rpc(id_: int, method_name: str, params: dict | None = None) -> dict:
    msg: dict = {"jsonrpc": "2.0", "id": id_, "method": method_name}
    if params is not None:
        msg["params"] = params
    return msg


def parse_rpc_body(raw: str) -> dict | None:
    """响应体可能是裸 JSON，也可能是 SSE（`data: {...}` 行）。宽松解析出一个 JSON-RPC 对象。"""
    raw = raw.strip()
    if not raw:
        return None
    if raw[0] in "{[":
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            obj = None
        if isinstance(obj, dict):
            return obj
        if isinstance(obj, list) and obj and isinstance(obj[0], dict):
            return obj[0]
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if not payload or payload == "[DONE]":
            continue
        try:
            obj = json.loads(payload)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            return obj
    return None


def check(label: str, fn) -> None:
    last = ""
    for attempt in range(1, ATTEMPTS + 1):
        try:
            ok, detail = fn()
        except Exception as exc:  # noqa: BLE001 — 网络/解析异常一律按“本次尝试失败”
            ok, detail = False, f"{type(exc).__name__}: {exc}"
        if ok:
            print(f"  ✅ {label}: {detail}" + (f" (第 {attempt} 次尝试)" if attempt > 1 else ""))
            return
        last = detail
        if attempt < ATTEMPTS:
            print(f"  …  {label}: 第 {attempt} 次未过（{detail}），{RETRY_SLEEP:g}s 后重试")
            time.sleep(RETRY_SLEEP)
    failures.append(f"{label}: {last}")
    print(f"  ❌ {label}: {last}")


# ── 1) 白名单装载诊断面 ────────────────────────────────────────────────────
def probe_servers():
    origin_header = {"origin": BASE, "accept": "application/json"}
    status, _hdrs, raw = request("GET", f"{BASE}/api/mcp/_servers", headers=origin_header)
    if status != 200:
        return False, f"HTTP {status} body={raw[:200]}"
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError:
        return False, f"非 JSON: {raw[:200]}"
    count = obj.get("serverCount")
    origin = obj.get("origin")
    ids = obj.get("servers")
    if origin == "default":
        return False, f"serverCount={count} origin=default（KV/var 均未装载，白名单为空）"
    if count != 2:
        return False, f"serverCount={count}（期望 2）origin={origin} servers={ids}"
    if ids is not None:
        missing = {"deepwiki", "context7"} - set(ids)
        if missing:
            return False, f"同源 ids 缺 {sorted(missing)}（got {ids}）"
    else:
        notes.append("_servers 未回显同源 ids 列表（Origin 未被判为同源）；按匿名诊断口径仅校验 serverCount")
    return True, f"serverCount={count} origin={origin}" + (f" servers={ids}" if ids else "")


# ── 2) 经代理面真打上游 ───────────────────────────────────────────────────
def probe_upstream(server_id: str):
    def run():
        status, hdrs, raw = request(
            "POST",
            f"{BASE}/api/mcp/{server_id}",
            body=rpc(1, "initialize", {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "oa-mcp-verify", "version": "1.0"},
            }),
            headers=RPC_HEADERS,
        )
        if status != 200:
            return False, f"initialize HTTP {status} body={raw[:200]}"
        init = parse_rpc_body(raw)
        if not init or "result" not in init:
            return False, f"initialize 无 result: {raw[:200]}"
        server_info = init["result"].get("serverInfo") or {}
        session_id = hdrs.get("mcp-session-id")

        list_headers = dict(RPC_HEADERS)
        if session_id:
            list_headers["mcp-session-id"] = session_id
        status2, _h2, raw2 = request(
            "POST", f"{BASE}/api/mcp/{server_id}", body=rpc(2, "tools/list", {}), headers=list_headers
        )
        if status2 != 200:
            return False, f"tools/list HTTP {status2} body={raw2[:200]}"
        listed = parse_rpc_body(raw2)
        tools = ((listed or {}).get("result") or {}).get("tools") or []
        if not tools:
            return False, f"tools/list 工具为空: {raw2[:200]}"
        names = [t.get("name") for t in tools if isinstance(t, dict)][:4]
        return True, f"serverInfo={server_info.get('name', '?')} tools={len(tools)} {names}"

    return run


# ── 3) 首页冒烟 ───────────────────────────────────────────────────────────
def probe_home():
    status, _hdrs, raw = request("GET", f"{BASE}/", headers={"accept": "text/html", "user-agent": UA})
    if status != 200:
        return False, f"HTTP {status}"
    for marker in ('id="app"', "one agent"):
        if marker not in raw:
            return False, f"首页缺少标记 {marker!r}"
    return True, f"HTTP 200，{len(raw)} bytes，渲染骨架在位"


def main() -> int:
    print(f"==> 线上 MCP 白名单验证 base={BASE}")
    print("==> [1/3] 白名单装载诊断 GET /api/mcp/_servers")
    check("_servers 装载", probe_servers)
    print("==> [2/3] 代理面真打上游 initialize + tools/list")
    for sid in ("deepwiki", "context7"):
        check(f"POST /api/mcp/{sid}", probe_upstream(sid))
    print("==> [3/3] 首页冒烟")
    check("GET /", probe_home)

    for note in notes:
        print(f"  ℹ️  {note}")
    if failures:
        print("\n==> 验证失败：")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("\n==> 验证通过：白名单 2 项已在生产面生效，上游可 initialize/tools-list，首页正常")
    return 0


if __name__ == "__main__":
    sys.exit(main())
