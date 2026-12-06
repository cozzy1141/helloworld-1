#!/usr/bin/env python3
"""bridge serve 隧道/serve 健康面的极简客户端（纯标准库）。

阻塞式 bootstrap 下，同 kernel 的 cell 全部串行排队在 wait cell 之后，
探活/维护 cell 永远排不上（见 reports/colab-bootstrap-ab-20261206.md）。
但 bridge serve 是 bootstrap 里以 ``start_new_session=True`` 脱离启动的
独立进程，经 WSS 注册到 relay；relay 按后端本地端口把 HTTP 转发给它。
于是维护可以绕开 kernel 队列、直接走 serve 面：

- ``GET  /v1/health``：免签只读，返回 ``{ok, name, runtime_id, ...}``；
  serve 进程活着且身份（name / runtime_id=lease_id）匹配才算探活通过。
- ``POST /v1/exec``：HMAC v2 签名（与 Go ``internal/auth`` 逐字一致：
  ``HMAC(token, "2\\n{ts}\\n{nonce}\\nPOST\\n{path}\\n{canonicalQuery}\\n{bodyHash}\\n")``），
  NDJSON 事件流 ``{t:"out"|"err", d:base64}`` + ``{t:"exit", code:n}``。

token 用 control 面已持有的 relay token——它就是 bootstrap 注入 serve
的 ``BRIDGE_TOKEN``，serve 侧用同一密钥验签，token 本身不上线。

参考实现是 bridge 仓的 ``internal/client``（Exec/Health）与
``internal/auth``（Sign）；本文件只实现维护面需要的两个操作。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

HEALTH_TIMEOUT_S = 10.0
EXEC_TIMEOUT_MARGIN_S = 30


def _canonical_query(raw: str) -> str:
    """与 Go auth.CanonicalQuery 对齐：解析后按 url.Values.Encode() 规则排序拼回。

    exec 请求无 query 时返回 ""；保留通用实现以免签名漂移。
    """
    if not raw:
        return ""
    pairs = urllib.parse.parse_qsl(raw, keep_blank_values=True)
    pairs.sort()
    return urllib.parse.urlencode(pairs, quote_via=urllib.parse.quote)


def sign_v2(token: str, ts: str, nonce: str, method: str, path: str, query: str, body_hash: str) -> str:
    mac = hmac.new(token.encode("utf-8"), digestmod=hashlib.sha256)
    for field in ("2", ts, nonce, method, path, _canonical_query(query), body_hash):
        mac.update(field.encode("utf-8"))
        mac.update(b"\n")
    return mac.hexdigest()


def _sign_path(base_url: str, path: str) -> str:
    """base URL 带路径前缀时剥前缀（与 Go client.signPath 同语义）。"""
    parsed = urllib.parse.urlparse(base_url)
    prefix = (parsed.path or "").rstrip("/")
    if prefix and (path == prefix or path.startswith(prefix + "/")):
        return path[len(prefix):] or "/"
    return path


def _join(base_url: str, path: str) -> str:
    return base_url.rstrip("/") + path


def bridge_health(base_url: str, timeout_s: float = HEALTH_TIMEOUT_S) -> dict[str, Any] | None:
    """GET {base}/v1/health（免签）。任何失败返回 None（不可达），不抛异常。"""
    if not base_url:
        return None
    req = urllib.request.Request(_join(base_url, "/v1/health"), method="GET")
    try:
        with urllib.request.urlopen(req, timeout=max(0.1, float(timeout_s))) as resp:  # noqa: S310 — 控制面回环 relay 端口
            if resp.status != 200:
                return None
            raw = resp.read(262144)
    except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException):
        return None
    try:
        doc = json.loads(raw)
    except (ValueError, TypeError):
        return None
    return doc if isinstance(doc, dict) else None


def bridge_exec(
    base_url: str,
    token: str,
    backend_name: str,
    argv: list[str],
    *,
    timeout_s: int = 60,
    stdin: str = "",
    cwd: str = "/tmp",
) -> tuple[str, str, int]:
    """POST {base}/v1/exec，返回 (stdout, stderr, rc)。

    rc=-1 表示没拿到 exit 事件（连接中断——serve 在命令执行中被杀掉时
    常见，调用方按“已无响应”语义处理）。HTTP 非 200 抛 RuntimeError。
    """
    if not base_url:
        raise RuntimeError("serve exec: empty base_url")
    if not token:
        raise RuntimeError("serve exec: empty token")
    if not argv:
        raise RuntimeError("serve exec: empty argv")
    body_obj: dict[str, Any] = {
        "argv": list(argv),
        "cwd": cwd or "/tmp",
        "timeout_s": int(timeout_s),
    }
    if stdin:
        body_obj["stdin"] = stdin
    body = json.dumps(body_obj, separators=(",", ":")).encode("utf-8")
    ts = str(int(time.time()))
    nonce = secrets.token_hex(16)
    path = "/v1/exec"
    sig = sign_v2(token, ts, nonce, "POST", _sign_path(base_url, path), "", hashlib.sha256(body).hexdigest())
    req = urllib.request.Request(_join(base_url, path), data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("X-Bridge-V", "2")
    req.add_header("X-Bridge-Nonce", nonce)
    req.add_header("X-Bridge-Ts", ts)
    req.add_header("X-Bridge-Sig", sig)
    if backend_name:
        req.add_header("Authorization", f"Bridge {backend_name}")
    out_parts: list[str] = []
    err_parts: list[str] = []
    rc = -1
    try:
        with urllib.request.urlopen(  # noqa: S310 — 控制面回环 relay 端口
            req, timeout=max(5.0, float(timeout_s) + EXEC_TIMEOUT_MARGIN_S)
        ) as resp:
            if resp.status != 200:
                msg = resp.read(4096).decode("utf-8", "replace")
                raise RuntimeError(f"serve exec HTTP {resp.status}: {msg.strip()}")
            for raw_line in resp:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if not isinstance(ev, dict):
                    continue
                kind = str(ev.get("t") or ev.get("type") or "")
                if kind in ("out", "err"):
                    data = ev.get("d")
                    if data is None:
                        data = ev.get("data") or ""
                    try:
                        text = base64.b64decode(str(data)).decode("utf-8", "replace")
                    except Exception:  # noqa: BLE001 — 单帧损坏不丢整条结果
                        text = str(data)
                    (out_parts if kind == "out" else err_parts).append(text)
                elif kind == "exit":
                    code = ev.get("code")
                    if code is None:
                        code = ev.get("exit_code")
                    try:
                        rc = int(code)  # type: ignore[arg-type]
                    except (TypeError, ValueError):
                        rc = -1
    except urllib.error.HTTPError as exc:
        msg = ""
        try:
            msg = exc.read(4096).decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            pass
        raise RuntimeError(f"serve exec HTTP {exc.code}: {msg.strip()}") from exc
    except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
        raise RuntimeError(f"serve exec unreachable: {type(exc).__name__}") from exc
    return "".join(out_parts), "".join(err_parts), rc
