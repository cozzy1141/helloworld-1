#!/usr/bin/env python3
"""只读探测 Colab 的 `/tun/m/*` 分配面，把"报错了"翻译成四选一结论。

为什么需要它：所有 headless Colab 工具（mcp-server-colab-exec / Replicant / colabctl native）
最终都落到同一条链路上 —— OAuth token → GET /tun/m/assign 拿 XSRF → POST 分配 runtime。
失败时的抱怨通常是"跑不起来"，但根因可能是完全不同的四件事：

    NO_TOKEN         没有 token / 过期           -> 重新登录，跟免费额度无关
    SCOPE_MISSING    缺 colaboratory scope       -> ADC 登录时漏 scope
    NOT_ENTITLED     账号没有该加速器权限        -> 免费号确实拿不到 L4/A100（T4 才有）
    QUOTA_EXCEEDED   配额耗尽                    -> 等额度恢复，换工具无用
    TOO_MANY         已有分配占用               -> 免费号一次只能挂一个 runtime
    OK_ASSIGNED      分配成功

默认**只做只读列举**（GET /tun/m/assignments），不改动账号状态。
`--allocate` 是显式动作且会在账号上留一个 runtime（免费号只能挂一个），慎用。

用法:
    python3 probe_assign.py --list-only                       # 安全：看现状
    python3 probe_assign.py --token-file ~/.config/colab-exec/token.json
    python3 probe_assign.py --allocate --accelerator T4       # 会真的分配
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

import config

#: `/tun/m/*` 只挂在**网页前端主机**上。这条是实测结论，不是猜的：
#:   带假 token 打 colab.research.google.com/tun/m/assignments -> 401（说明路由存在、只是没过鉴权）
#:   同样打 colab.pa.googleapis.com/tun/m/...            -> 404（说明这个 host 根本没有这条路径）
#: 所以 pa.googleapis.com 只用于 RuntimeService RPC 之类的后端调用，别拿它拼 assign。
WEB_HOST = "https://colab.research.google.com"
API_HOST = "https://colab.pa.googleapis.com"
TUN = "/tun/m"
# 这些头是 Colab 前端/官方 CLI 实际发送的集合；缺 X-Colab-Client-Agent 会被拒
BASE_HEADERS = {
    "X-Colab-Client-Agent": "colab-lab-probe",
    "x-goog-api-client": "gl-python/3.12 colab-lab/1",
    "Accept": "application/json",
}
XSSI_PREFIX = ")]}'\n"

#: 判定表：关键词命中即归类。顺序重要 —— 越具体的越靠前。
CLASSIFIERS: list[tuple[str, tuple[str, ...]]] = [
    ("SCOPE_MISSING", ("SCOPE_NOT_PERMITTED", "insufficient authentication scopes", "scope")),
    (
        "NOT_ENTITLED",
        (
            "not entitled",
            "entitlement",
            "accelerator is not",
            "no accelerator",
            "unsupported accelerator",
            "permission_denied_accelerator",
        ),
    ),
    ("TOO_MANY_ASSIGNMENTS", ("TooManyAssignments", "too many assignments", "already assigned")),
    ("QUOTA_EXCEEDED", ("QUOTA_EXCEEDED", "quota", "compute units", "rate limit")),
]


def _is_html(blob: str) -> bool:
    head = blob.lstrip()[:200].lower()
    return head.startswith("<!doctype html") or head.startswith("<html")


def classify(status: int | None, body: str, has_assignment: bool) -> tuple[str, str]:
    """返回 (verdict, reason)。verdict 是给下游脚本用的稳定标识。"""
    blob = body or ""
    if has_assignment:
        return "OK_ASSIGNED", "response contains endpoint + runtimeProxyInfo"
    if status == 404 and _is_html(blob):
        return (
            "WRONG_HOST",
            "HTTP 404 HTML — 该 host 上没有这条路径（换 colab.research.google.com）",
        )
    if status == 401 and _is_html(blob):
        return "NO_TOKEN", "HTTP 401 HTML — 路由存在但 token 无效/过期（这是好事：说明路径对）"
    # 下面两条是实测出来的，不是猜：免费号请求 L4 -> 400 空 HTML；已持 runtime 再请求 -> 412。
    # 两个响应体都是通用 Google 错误页，不含 quota/entitlement 任何关键词，
    # 只按关键词匹配的工具会误报成 PROTOCOL_DRIFT（协议漂移）。
    if status == 412:
        return "TOO_MANY_ASSIGNMENTS", "HTTP 412 Precondition Failed — 已经有一个 runtime 在占着"
    if status == 400 and _is_html(blob):
        return "NOT_ENTITLED", "HTTP 400 空 HTML — 该账号没有这个加速器的资格（免费号请求 L4 即此）"
    if status in (401,):
        return "NO_TOKEN", f"HTTP 401 — token 无效/过期（{blob[:120]}）"
    if status is None:
        return "UNREACHABLE", f"网络不可达：{blob[:160]}"
    for verdict, needles in CLASSIFIERS:
        if any(n.lower() in blob.lower() for n in needles):
            return verdict, f"HTTP {status} — 命中关键词 {needles[0]!r}"
    if status == 403:
        return "SCOPE_MISSING", f"HTTP 403 — 未命中已知关键词（{blob[:160]}）"
    if status == 429:
        return "QUOTA_EXCEEDED", "HTTP 429"
    if status is not None and 200 <= status < 300:
        return "EMPTY", "HTTP 2xx 但没有 assignment（多数情况=当前无 runtime）"
    return "PROTOCOL_DRIFT", f"HTTP {status} — 结构与关键词都不匹配（{blob[:160]}）"


def load_token(args: argparse.Namespace) -> str | None:
    if args.token:
        return args.token
    token = config.colab_token()
    if token:
        return token
    # 优先凭证库：明文 token.json 只是历史遗留，doctor 会提醒删掉
    try:
        import colab_auth

        info = colab_auth.load_authorized_user()
        if info.get("token"):
            print("[token] 来自凭证库 colab/oauth")
            return info["token"]
    except (SystemExit, Exception):  # noqa: BLE001 — 仓库不存在就继续走下面的文件路径
        pass

    path = Path(args.token_file).expanduser()
    if path.is_file():
        try:
            data = json.loads(path.read_text())
        except json.JSONDecodeError:
            return None
        # mcp-server-colab-exec 的缓存是 google-auth 的 authorized_user 格式
        return data.get("access_token") or data.get("token")
    return None


def http(
    method: str,
    path: str,
    params: dict[str, str],
    token: str,
    extra: dict[str, str] | None = None,
    host: str | None = None,
) -> tuple[int | None, str]:
    url = f"{host or WEB_HOST}{path}?{urllib.parse.urlencode(params)}"
    headers = {**BASE_HEADERS, "Authorization": f"Bearer {token}"}
    if extra:
        headers.update(extra)
    req = urllib.request.Request(url, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310 - 固定常量域名
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")
    except urllib.error.URLError as exc:
        return None, f"<network: {exc.reason}>"


def strip_xssi(raw: str) -> str:
    return raw[len(XSSI_PREFIX) :] if raw.startswith(XSSI_PREFIX) else raw


def parse_json(raw: str) -> dict[str, Any]:
    try:
        val = json.loads(strip_xssi(raw))
        return val if isinstance(val, dict) else {"_raw": val}
    except json.JSONDecodeError:
        return {"_parse_error": True, "_raw": strip_xssi(raw)[:600]}


def assignment_summary(data: dict[str, Any]) -> dict[str, Any]:
    proxy = data.get("runtimeProxyInfo") or {}
    return {
        "endpoint": data.get("endpoint"),
        "proxy_url": (proxy.get("url") or "").rstrip("/") or None,
        "has_proxy_token": bool(proxy.get("token")),
        "accelerator": data.get("accelerator"),
        "variant": data.get("variant"),
        "machine_shape": data.get("machineShape"),
        "is_reused": bool(data.get("_reused")),
    }


def new_notebook_hash() -> str:
    """Colab 的 nbh 是 44 字符的 uuid 变形（下划线 + 点填充）。"""
    raw = str(uuid.uuid4())
    return raw.replace("-", "_") + "." * (44 - len(raw))


def main() -> int:
    ap = argparse.ArgumentParser(description="read-only probe of Colab /tun/m/*")
    ap.add_argument("--token", default=None, help="OAuth access token（或 COLAB_TOKEN）")
    ap.add_argument("--token-file", default="~/.config/colab-exec/token.json")
    ap.add_argument("--accelerator", default="T4", help="T4=免费档 / L4、A100=付费档")
    ap.add_argument("--list-only", action="store_true", help="只列现有分配（默认行为）")
    ap.add_argument(
        "--allocate", action="store_true", help="真的发起分配；会在账号上留下一个 runtime"
    )
    ap.add_argument("--out", default="results/probe.json")
    args = ap.parse_args()

    token = load_token(args)
    result: dict[str, Any] = {
        "probe": "colab_tun_m",
        "web_host": WEB_HOST,
        "api_host": API_HOST,
        "accelerator_requested": args.accelerator,
        "token_present": token is not None,
    }

    if not token:
        print("没有 token。三种给法任选：")
        print("  1) 先跑一次 mcp-server-colab-exec（浏览器授权），再用默认 --token-file 读取")
        print("  2) export COLAB_TOKEN=$(...access token...)")
        print("  3) python3 probe_assign.py --token <token>")
        print("\n注意：access token 约 1 小时过期，过期后会得到 NO_TOKEN 而不是额度问题。")
        result["verdict"], result["reason"] = "NO_TOKEN", "no token supplied"
        _write(args.out, result)
        return 2

    # --- 0) host 矩阵：确认哪台主机真的承载 /tun/m/*（顺带留证）---
    host_matrix = {}
    for name, host in (("web", WEB_HOST), ("api", API_HOST)):
        st, rw = http("GET", f"{TUN}/assignments", {"authuser": "0"}, token, host=host)
        v, _ = classify(st, rw, has_assignment=False)
        host_matrix[name] = {"host": host, "status": st, "verdict": v, "is_html": _is_html(rw)}
        print(f"[host matrix] {name:<3} {host:<40} HTTP {st}  {v}")
    result["host_matrix"] = host_matrix

    # --- 1) 只读：现有分配（只在 web 主机上做，那才是权威）---
    status, raw = http("GET", f"{TUN}/assignments", {"authuser": "0"}, token)
    data = parse_json(raw)
    existing = data.get("assignments") or []
    verdict, reason = classify(status, raw, has_assignment=False)
    print(
        f"[assignments] HTTP {status}  entries={len(existing) if isinstance(existing, list) else '?'}"
    )
    for a in existing if isinstance(existing, list) else []:
        print(
            f"   - {a.get('endpoint')}  accel={a.get('accelerator')}  "
            f"variant={a.get('variant')}"
        )
    result["assignments_listing"] = {
        "status": status,
        "count": len(existing) if isinstance(existing, list) else None,
        "raw_head": strip_xssi(raw)[:400],
    }
    # 列举成功就说明认证 + scope 都是好的，这本身就是关键证据
    if status == 200:
        verdict, reason = "AUTH_OK", "assignments listing succeeded (token + scope valid)"

    if not args.allocate:
        result["verdict"], result["reason"] = verdict, reason
        print(f"\nverdict: {verdict}\nreason : {reason}")
        if existing:
            print("\n账号上已有 runtime 占用 —— 免费号一次只能挂一个，" "先 detach/stop 再谈分配。")
        _write(args.out, result)
        return 0

    # --- 2) 显式分配：两步 XSRF 流程 ---
    nbh = new_notebook_hash()
    params = {"nbh": nbh, "authuser": "0", "variant": "GPU", "accelerator": args.accelerator}
    status, raw = http("GET", f"{TUN}/assign", params, token)
    data = parse_json(raw)
    print(f"[assign GET ] HTTP {status}  keys={sorted(k for k in data if not k.startswith('_'))}")
    result["assign_get"] = {"status": status, "raw_head": strip_xssi(raw)[:800]}

    if data.get("endpoint") and (data.get("runtimeProxyInfo") or {}).get("url"):
        data["_reused"] = True
        summary = assignment_summary(data)
        result["assignment"] = summary
        result["verdict"], result["reason"] = "OK_ASSIGNED", "GET returned an existing assignment"
        print(f"\nverdict: OK_ASSIGNED (reused)\n  {summary}")
        _write(args.out, result)
        return 0

    xsrf = data.get("token") or data.get("xsrfToken")
    if not xsrf:
        verdict, reason = classify(status, raw, has_assignment=False)
        result["verdict"], result["reason"] = verdict, reason
        print(f"\nverdict: {verdict}\nreason : {reason}")
        _write(args.out, result)
        return 1

    status2, raw2 = http("POST", f"{TUN}/assign", params, token, {"X-Goog-Colab-Token": xsrf})
    data2 = parse_json(raw2)
    summary = assignment_summary(data2)
    result["assign_post"] = {"status": status2, "raw_head": strip_xssi(raw2)[:800], **summary}

    verdict, reason = classify(status2, raw2, has_assignment=bool(summary["endpoint"]))
    result["verdict"], result["reason"] = verdict, reason
    print(f"[assign POST] HTTP {status2}")
    print(f"\nverdict: {verdict}\nreason : {reason}")
    if summary["proxy_url"]:
        print(f"  proxy  {summary['proxy_url']}")
        print(f"  accel  {summary['accelerator']}  shape={summary['machine_shape']}")
        print(
            "\n现在可以用这个 runtime 做后续测试；结束后记得停掉"
            "（`colab stop` 或对应工具的 detach），免费号一次只能挂一个。"
        )
    _write(args.out, result)
    return 0 if verdict == "OK_ASSIGNED" else 1


def _write(path: str, payload: dict[str, Any]) -> None:
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    sys.exit(main())
