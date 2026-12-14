#!/usr/bin/env python3
"""Foresight 远程 MCP 的 stdio 代理 + 探针（最小适配层）。

为什么需要它
------------
执行端框架的 MCP 单元注册文件同时支持 ``stdio`` 与 ``remote`` 两种形态，但
只支持本地进程的 MCP 客户端（含 pi/ACP）未必会自己走 OAuth。这里提供一个
**只依赖标准库**的转发器：

    MCP 客户端 ──stdio JSON-RPC──> 本代理 ──HTTP POST──> 控制面 broker ──> Foresight

凭据纪律
--------
* 租约上只有 capability（``FORESIGHT_MCP_CAPABILITY``），由控制面 broker
  注入真正的 ``Bearer``；本代理不读 vault、不写 token、不把凭据放进 argv。
* 控制面/人肉排障时可用 ``FORESIGHT_ACCESS_TOKEN`` 直接对 Foresight 说话，
  该值只存在于进程环境，探针结束即消失，不落盘。
* 401/403 只回结构化错误，不回显任何请求头。

用法::

    # stdio 代理（MCP 客户端把本进程当成 server）
    python3 foresight_mcp_proxy.py

    # 授权后验证 tools/list（这是回测验收的第一步）
    FORESIGHT_MCP_BROKER_URL=http://127.0.0.1:PORT/v1/api/foresight/mcp \\
    FORESIGHT_MCP_CAPABILITY=cba_... \\
    python3 foresight_mcp_proxy.py --probe

    # 调用一个工具（例如已知策略回测）
    python3 foresight_mcp_proxy.py --call TOOL --args '{"...": "..."}'

环境变量
--------
``FORESIGHT_MCP_BROKER_URL``  broker 入口（优先）；也可用 ``--url`` 覆盖。
``FORESIGHT_MCP_URL``         直连地址（默认 https://foresight.trading/mcp）。
``FORESIGHT_MCP_CAPABILITY``  租约侧 capability（broker 模式）。
``FORESIGHT_ACCESS_TOKEN``    直连 access token（仅内存，broker 模式优先）。
``FORESIGHT_MCP_TIMEOUT``     单次 HTTP 超时秒数（默认 120）。
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_URL = os.environ.get("FORESIGHT_MCP_URL", "").strip() or "https://foresight.trading/mcp"
PROTOCOL_VERSION = os.environ.get("MCP_PROTOCOL_VERSION", "").strip() or "2025-06-18"
DEFAULT_TIMEOUT = 120.0


class ProxyError(RuntimeError):
    """可预期的传输/协议错误；main 会转成结构化输出，不打印请求头。"""


def _endpoint() -> str:
    return (
        os.environ.get("FORESIGHT_MCP_BROKER_URL", "").strip()
        or os.environ.get("FORESIGHT_MCP_URL", "").strip()
        or DEFAULT_URL
    )


def _authorization() -> tuple[str, str]:
    """返回 (header_value, mode)；broker 模式优先，且此时不读 access token。"""
    cap = os.environ.get("FORESIGHT_MCP_CAPABILITY", "").strip()
    if cap:
        return "Bearer " + cap, "broker-capability"
    access = os.environ.get("FORESIGHT_ACCESS_TOKEN", "").strip()
    if access:
        return "Bearer " + access, "direct-access-token"
    raise ProxyError(
        "缺少凭据：设置 FORESIGHT_MCP_CAPABILITY（经 broker）或 "
        "FORESIGHT_ACCESS_TOKEN（仅内存排障）后重试"
    )


def _timeout() -> float:
    raw = os.environ.get("FORESIGHT_MCP_TIMEOUT", "").strip()
    if not raw:
        return DEFAULT_TIMEOUT
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_TIMEOUT
    return value if value > 0 else DEFAULT_TIMEOUT


def _parse_body(content_type: str, raw: bytes) -> list[dict]:
    """解析 JSON 或 SSE；返回消息列表（空体返回 []）。"""
    text = raw.decode("utf-8", "replace").strip()
    if not text:
        return []
    if "text/event-stream" in (content_type or "").lower():
        messages: list[dict] = []
        for block in text.replace("\r\n", "\n").split("\n\n"):
            data = "\n".join(
                line[5:].lstrip() for line in block.split("\n") if line.startswith("data:")
            ).strip()
            if not data or data == "[DONE]":
                continue
            try:
                parsed = json.loads(data)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                messages.append(parsed)
        return messages
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise ProxyError(f"上游返回的不是 JSON：{text[:200]!r}") from exc
    return [parsed] if isinstance(parsed, dict) else []


class Session:
    """一个 Streamable HTTP MCP 会话；负责 session id 与 JSON-RPC 往返。"""

    def __init__(self, url: str, authorization: str, mode: str, timeout: float | None = None):
        self.url = url
        self.authorization = authorization
        self.mode = mode
        self.timeout = timeout or _timeout()
        self.session_id = ""
        self.protocol_version = ""

    def post(self, payload: dict) -> list[dict]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": self.authorization,
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        if self.protocol_version:
            headers["MCP-Protocol-Version"] = self.protocol_version
        req = urllib.request.Request(
            self.url,
            data=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                sid = resp.headers.get("Mcp-Session-Id") or resp.headers.get("mcp-session-id")
                if sid:
                    self.session_id = sid
                ctype = resp.headers.get("Content-Type", "")
                return _parse_body(ctype, resp.read())
        except urllib.error.HTTPError as exc:
            body = ""
            try:
                body = exc.read().decode("utf-8", "replace")[:500]
            except OSError:
                pass
            hint = ""
            if exc.code == 401:
                hint = (
                    "（OAuth 未授权/token 过期：先完成浏览器 consent，"
                    "再由控制面 broker 换新 token；不要在本进程重试登录）"
                )
            raise ProxyError(f"上游 HTTP {exc.code}{hint}：{body}") from exc
        except urllib.error.URLError as exc:
            raise ProxyError(f"连接上游失败：{exc.reason}") from exc

    def initialize(self) -> dict:
        messages = self.post(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "colab-lab-foresight-proxy", "version": "0.1.0"},
                },
            }
        )
        result = next((m for m in messages if m.get("id") == 1), None)
        if result is None:
            raise ProxyError("initialize 没有返回 JSON-RPC 响应")
        if "error" in result:
            raise ProxyError(
                "initialize 失败：" + json.dumps(result["error"], ensure_ascii=False)
            )
        self.protocol_version = str((result.get("result") or {}).get("protocolVersion") or "")
        # initialized 是通知：没有 id，上游通常回 202/空体。
        self.post({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
        return result.get("result") or {}

    def request(self, msg_id: int, method: str, params: dict | None = None) -> dict:
        messages = self.post(
            {"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params or {}}
        )
        result = next((m for m in messages if m.get("id") == msg_id), None)
        if result is None:
            raise ProxyError(f"{method} 没有返回 JSON-RPC 响应")
        return result


def probe(url: str | None = None) -> dict:
    """initialize + tools/list，返回用户可对照的结构化清单。"""
    authorization, mode = _authorization()
    session = Session(url or _endpoint(), authorization, mode)
    init = session.initialize()
    listed = session.request(2, "tools/list", {})
    if "error" in listed:
        raise ProxyError("tools/list 失败：" + json.dumps(listed["error"], ensure_ascii=False))
    tools = []
    for tool in (listed.get("result") or {}).get("tools") or []:
        if not isinstance(tool, dict):
            continue
        annotations = tool.get("annotations") if isinstance(tool.get("annotations"), dict) else {}
        tools.append(
            {
                "name": tool.get("name"),
                "description": tool.get("description") or "",
                "read_only": bool(annotations.get("readOnlyHint")),
                "destructive": bool(annotations.get("destructiveHint")),
                "input_schema": tool.get("inputSchema") or {},
            }
        )
    return {
        "ok": True,
        "endpoint": session.url,
        "auth_mode": mode,
        "protocol_version": session.protocol_version,
        "server": (init.get("serverInfo") or {}),
        "capabilities": init.get("capabilities") or {},
        "tool_count": len(tools),
        "tools": sorted(tools, key=lambda t: str(t.get("name"))),
    }


def call_tool(name: str, arguments: dict, url: str | None = None) -> dict:
    authorization, mode = _authorization()
    session = Session(url or _endpoint(), authorization, mode)
    session.initialize()
    result = session.request(2, "tools/call", {"name": name, "arguments": arguments})
    return {
        "ok": "error" not in result,
        "endpoint": session.url,
        "auth_mode": mode,
        "tool": name,
        "response": result,
    }


def _read_message(line: str) -> dict | None:
    line = line.strip()
    if not line:
        return None
    try:
        parsed = json.loads(line)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def serve_stdio(out=None, url: str | None = None) -> int:
    """stdio 循环：一行一条 JSON-RPC；通知无响应，其余回写一条响应。"""
    out = out or sys.stdout
    authorization, mode = _authorization()
    session = Session(url or _endpoint(), authorization, mode)
    # 客户端通常会先发 initialize；不替它发，但响应要原样透传。
    for raw in sys.stdin:
        message = _read_message(raw)
        if message is None:
            continue
        try:
            replies = session.post(message)
            if message.get("method") == "initialize":
                # 会话级协议版本由 initialize 结果决定；后续请求带上它。
                for reply in replies:
                    if reply.get("id") == message.get("id"):
                        result = reply.get("result") or {}
                        version = str(result.get("protocolVersion") or "")
                        if version:
                            session.protocol_version = version
                        break
        except ProxyError as exc:
            if "id" not in message:
                sys.stderr.write("foresight-mcp-proxy: %s\n" % exc)
                continue
            replies = [
                {
                    "jsonrpc": "2.0",
                    "id": message.get("id"),
                    "error": {"code": -32603, "message": str(exc)},
                }
            ]
        for reply in replies:
            out.write(json.dumps(reply, ensure_ascii=False) + "\n")
            out.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)

    def take(flag: str, default: str = "") -> str:
        if flag in args:
            i = args.index(flag)
            if i + 1 < len(args):
                value = args[i + 1]
                del args[i : i + 2]
                return value
        return default

    url = take("--url", "")
    name = take("--call", "")
    raw_args = take("--args", "{}")
    try:
        if "--probe" in args:
            print(json.dumps(probe(url or None), indent=2, ensure_ascii=False, sort_keys=True))
            return 0
        if name:
            arguments = json.loads(raw_args or "{}")
            if not isinstance(arguments, dict):
                raise ProxyError("--args 必须是 JSON 对象")
            print(
                json.dumps(
                    call_tool(name, arguments, url or None),
                    indent=2,
                    ensure_ascii=False,
                    sort_keys=True,
                )
            )
            return 0
        return serve_stdio(url=url or None)
    except ProxyError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 3
    except json.JSONDecodeError as exc:
        print(
            json.dumps(
                {"ok": False, "error": f"--args 不是合法 JSON：{exc}"}, ensure_ascii=False
            )
        )
        return 2


if __name__ == "__main__":
    sys.exit(main())
